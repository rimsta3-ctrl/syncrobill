import asyncio
import hashlib
import io
import os
from datetime import datetime, timezone
from decimal import Decimal

import pdfplumber
from dotenv import load_dotenv
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from PIL import Image
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address
from web3 import Web3

# Must run before importing validators, which reads its API keys at import time
load_dotenv()

from chain import (  # noqa: E402
    ChainReader,
    ChainUnavailable,
    get_chain,
    require_open_shipment,
    router as chain_router,
)
from validators import validate_document  # noqa: E402

# ── Config ─────────────────────────────────────────────────────────────────

PRIVATE_KEY    = os.getenv("SYNCROBILL_SIGNER_PRIVATE_KEY")
MIN_CONFIDENCE = float(os.getenv("MIN_CONFIDENCE", "0.75"))

validation_cache  = {}   # (pdf_hash, value in wei) → validation result
validation_history = []  # list of past validation summaries

# ── App ────────────────────────────────────────────────────────────────────

limiter = Limiter(key_func=get_remote_address)

app = FastAPI(
    title="SyncroBill API",
    description="Bill of Lading validation and read access to the Syncrobil escrow contract.",
)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(chain_router)


@app.exception_handler(ChainUnavailable)
def chain_unavailable_handler(request: Request, exc: ChainUnavailable):
    return JSONResponse(status_code=503, content={"detail": "Blockchain node or contract unreachable"})

# ── PDF text extraction ────────────────────────────────────────────────────

def extract_text_from_pdf(pdf_bytes: bytes) -> str:
    text = ""

    try:
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            for page in pdf.pages:
                page_text = page.extract_text()
                if page_text:
                    text += page_text + "\n"
    except Exception as e:
        print(f"pdfplumber extraction failed: {e}")

    if len(text.strip()) < 50:
        try:
            import fitz
            import pytesseract

            doc = fitz.open(stream=pdf_bytes, filetype="pdf")
            for page in doc:
                pix = page.get_pixmap(dpi=200)
                img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                text += pytesseract.image_to_string(img) + "\n"
        except ImportError:
            print("PyMuPDF or pytesseract not installed — skipping OCR")
        except Exception as e:
            print(f"OCR failed: {e}")

    return text.strip()

# ── Signature ──────────────────────────────────────────────────────────────

def sign_document(shipment_id: int, pdf_hash: str, value_wei: int) -> str:
    """Signs what submitBL rebuilds: keccak256(abi.encodePacked(id, docHash, value)).

    The id and the amount are part of the message, so the signature is useless
    for any other shipment.
    """
    digest = Web3.solidity_keccak(
        ["uint256", "bytes32", "uint256"],
        [shipment_id, bytes.fromhex(pdf_hash), value_wei],
    )
    signed = Account.sign_message(encode_defunct(primitive=digest), private_key=PRIVATE_KEY)
    return "0x" + bytes(signed.signature).hex()

# ── Routes ─────────────────────────────────────────────────────────────────

@app.post("/validate-bl")
@limiter.limit("10/minute")
async def validate_bl(
    request: Request,
    file: UploadFile = File(...),
    shipment_id: int = Form(...),
    chain: ChainReader = Depends(get_chain),
):
    """Validates a B/L for one shipment and signs it. The expected amount is read
    from the contract, never taken from the caller."""
    if not PRIVATE_KEY:
        raise HTTPException(status_code=503, detail="SYNCROBILL_SIGNER_PRIVATE_KEY is not set")

    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are accepted")

    shipment  = await run_in_threadpool(require_open_shipment, chain, shipment_id)
    value_wei = Web3.to_wei(Decimal(shipment.value), "ether")

    pdf_bytes = await file.read()

    # 1. Hash the raw bytes — this is what goes on-chain
    pdf_hash = hashlib.sha256(pdf_bytes).hexdigest()

    # 2. Extract text
    text = extract_text_from_pdf(pdf_bytes)
    if not text:
        raise HTTPException(status_code=400, detail="Could not extract text from PDF")

    # 3. Validate (cache hit skips AI entirely)
    #    The amount is part of the key: the verdict on a document depends on it
    cache_key = (pdf_hash, value_wei)
    if cache_key in validation_cache:
        print(f"Cache hit for {pdf_hash[:12]}...")
        result = validation_cache[cache_key]
    else:
        result = await validate_document(text, float(shipment.value))
        validation_cache[cache_key] = result

    # 4. Reject invalid documents
    if not result.get("is_valid"):
        raise HTTPException(
            status_code=400,
            detail={
                "message":    "Bill of Lading validation failed",
                "reason":     result.get("rejection_reason", "Document does not meet requirements"),
                "confidence": result.get("confidence", 0),
                "details":    result,
            },
        )

    # 5. Reject low-confidence results
    if result.get("confidence", 0) < MIN_CONFIDENCE:
        raise HTTPException(
            status_code=400,
            detail={
                "message":    "Document confidence too low",
                "confidence": result.get("confidence"),
                "threshold":  MIN_CONFIDENCE,
            },
        )

    # 6. Sign the hash for this shipment only
    signature = sign_document(shipment_id, pdf_hash, value_wei)

    # 7. Record in history
    validation_history.append({
        "shipment_id":  shipment_id,
        "hash":         pdf_hash,
        "filename":     file.filename,
        "timestamp":    datetime.now(timezone.utc).isoformat(),
        "confidence":   result.get("confidence"),
        "validated_by": result.get("validated_by", "unknown"),
        "shipper":      result.get("shipper"),
        "consignee":    result.get("consignee"),
        "fraud_flags":  result.get("fraud_flags", []),
    })

    return {
        "valid":      True,
        "hash":       "0x" + pdf_hash,
        "signature":  signature,
        "confidence": result.get("confidence"),
        "validated_by": result.get("validated_by"),
        "extracted": {
            "shipper":     result.get("shipper"),
            "consignee":   result.get("consignee"),
            "goods":       result.get("goods_description"),
            "amount":      result.get("amount_found"),
            "fraud_flags": result.get("fraud_flags", []),
        },
    }


@app.get("/validations")
def get_validation_history():
    """Returns all validated documents in this session."""
    return {"count": len(validation_history), "validations": validation_history}


@app.get("/health")
def health():
    from validators import GEMINI_API_KEY, GEMINI_MODEL, GROQ_API_KEY, GROQ_MODEL
    return {
        "status":         "ok",
        "min_confidence": MIN_CONFIDENCE,
        "gemini":         {"enabled": bool(GEMINI_API_KEY), "model": GEMINI_MODEL},
        "groq":           {"enabled": bool(GROQ_API_KEY),   "model": GROQ_MODEL},
    }