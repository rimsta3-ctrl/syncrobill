import asyncio
import hashlib
import io
import os
from datetime import datetime, timezone

import pdfplumber
from dotenv import load_dotenv
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from PIL import Image
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

# Must run before importing validators, which reads its API keys at import time
load_dotenv()

from chain import ChainUnavailable, router as chain_router  # noqa: E402
from validators import validate_document  # noqa: E402

# ── Config ─────────────────────────────────────────────────────────────────

PRIVATE_KEY    = os.getenv("SYNCROBILL_SIGNER_PRIVATE_KEY")
MIN_CONFIDENCE = float(os.getenv("MIN_CONFIDENCE", "0.75"))

validation_cache  = {}   # pdf_hash → validation result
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

# ── Routes ─────────────────────────────────────────────────────────────────

@app.post("/validate-bl")
@limiter.limit("10/minute")
async def validate_bl(
    request: Request,
    file: UploadFile = File(...),
    expected_amount: float = Form(...),
):
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are accepted")

    pdf_bytes = await file.read()

    # 1. Hash the raw bytes — this is what goes on-chain
    pdf_hash = hashlib.sha256(pdf_bytes).hexdigest()

    # 2. Extract text
    text = extract_text_from_pdf(pdf_bytes)
    if not text:
        raise HTTPException(status_code=400, detail="Could not extract text from PDF")

    # 3. Validate (cache hit skips AI entirely)
    if pdf_hash in validation_cache:
        print(f"Cache hit for {pdf_hash[:12]}...")
        result = validation_cache[pdf_hash]
    else:
        result = await validate_document(text, expected_amount)
        validation_cache[pdf_hash] = result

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

    # 6. Sign the hash
    msg    = encode_defunct(hexstr=pdf_hash)
    signed = Account.sign_message(msg, private_key=PRIVATE_KEY)

    # 7. Record in history
    validation_history.append({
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
        "hash":       pdf_hash,
        "signature":  signed.signature.hex(),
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