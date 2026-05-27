import asyncio
import hashlib
import io
import json
import os
import re

import google.generativeai as genai
import pdfplumber
from dotenv import load_dotenv
from eth_account import Account
from eth_account.messages import encode_defunct
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from PIL import Image
from slowapi import Limiter, _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

load_dotenv()

# ── Config ─────────────────────────────────────────────────────────────────

validation_cache = {}  # in-memory cache, resets on restart

PRIVATE_KEY     = os.getenv("SYNCROBILL_SIGNER_PRIVATE_KEY")
GEMINI_API_KEY  = os.getenv("GEMINI_API_KEY")
GEMINI_MODEL    = "gemini-2.5-flash"
MIN_CONFIDENCE  = float(os.getenv("MIN_CONFIDENCE", "0.75"))

if GEMINI_API_KEY:
    genai.configure(api_key=GEMINI_API_KEY)

# ── App ────────────────────────────────────────────────────────────────────

limiter = Limiter(key_func=get_remote_address)

app = FastAPI()
app.state.limiter = limiter

# Without this, hitting the rate limit returns a 500 instead of a clean 429
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ── PDF text extraction ────────────────────────────────────────────────────

def extract_text_from_pdf(pdf_bytes: bytes) -> str:
    text = ""

    # First try: digital text extraction with pdfplumber
    try:
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            for page in pdf.pages:
                page_text = page.extract_text()
                if page_text:
                    text += page_text + "\n"
    except Exception as e:
        print(f"pdfplumber extraction failed: {e}")

    # Second try: OCR for scanned/image PDFs (requires PyMuPDF + pytesseract)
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

# ── AI validation ──────────────────────────────────────────────────────────

async def validate_with_ai(text: str, expected_amount: float) -> dict:
    if not GEMINI_API_KEY:
        print("No GEMINI_API_KEY found — using fallback keyword check")
        return fallback_keyword_check(text, expected_amount)

    prompt = f"""You are a trade finance document validator. Analyze the following document and determine if it is a valid Bill of Lading.
The document may be in any language. Extract fields regardless of language.

A valid Bill of Lading MUST contain:
1. The words "Bill of Lading" (or B/L)
2. A Shipper name or company
3. A Consignee name or company
4. A description of goods being shipped
5. A monetary amount close to {expected_amount} ETH equivalent

Also check for fraud indicators: inconsistent dates, mismatched port names, suspicious round numbers, copy/paste artifacts, or contradictory information.
List any suspicious findings in the fraud_flags array. If nothing suspicious, return an empty array.

Document text:
---
{text[:3000]}
---

Respond ONLY with a JSON object, no markdown, no backticks, no explanation:
{{
  "is_valid": true or false,
  "confidence": 0.0 to 1.0,
  "shipper": "extracted shipper name or null",
  "consignee": "extracted consignee name or null",
  "goods_description": "extracted goods description or null",
  "amount_found": "extracted amount as string or null",
  "amount_matches": true or false,
  "rejection_reason": "reason if invalid, otherwise null",
  "fraud_flags": ["list of suspicious findings, or empty array if none"]
}}"""

    try:
        model = genai.GenerativeModel(GEMINI_MODEL)
        loop = asyncio.get_event_loop()
        response = await loop.run_in_executor(
            None,
            lambda: model.generate_content(prompt)
        )
        raw = response.text.strip()
        raw = re.sub(r"```json|```", "", raw).strip()
        return json.loads(raw)

    except json.JSONDecodeError as e:
        print(f"Gemini returned unparseable JSON: {e} — falling back to keyword check")
        return fallback_keyword_check(text, expected_amount)
    except Exception as e:
        print(f"Gemini API error: {e} — falling back to keyword check")
        return fallback_keyword_check(text, expected_amount)

# ── Fallback: keyword matching ─────────────────────────────────────────────

def fallback_keyword_check(text: str, expected_amount: float) -> dict:
    text_lower = text.lower()
    required   = ["bill of lading", "shipper", "consignee"]
    missing    = [kw for kw in required if kw not in text_lower]

    amount_str   = str(expected_amount)
    amount_found = amount_str in text

    return {
        "is_valid":          len(missing) == 0 and amount_found,
        "confidence":        0.6 if len(missing) == 0 else 0.0,
        "shipper":           None,
        "consignee":         None,
        "goods_description": None,
        "amount_found":      amount_str if amount_found else None,
        "amount_matches":    amount_found,
        "rejection_reason":  f"Missing keywords: {missing}" if missing else None,
        "fraud_flags":       [],
    }

# ── Routes ─────────────────────────────────────────────────────────────────

@app.post("/validate-bl")
@limiter.limit("10/minute")
async def validate_bl(
    request: Request,            # required by slowapi — must be first
    file: UploadFile = File(...),
    expected_amount: float = Form(...),
):
    if not file.filename.lower().endswith(".pdf"):
        raise HTTPException(status_code=400, detail="Only PDF files are accepted")

    pdf_bytes = await file.read()

    # 1. Hash the raw bytes — this is what goes on-chain
    pdf_hash = hashlib.sha256(pdf_bytes).hexdigest()

    # 2. Extract text from the PDF
    text = extract_text_from_pdf(pdf_bytes)
    if not text:
        raise HTTPException(status_code=400, detail="Could not extract text from PDF")

    # 3. Run AI validation (use cache if same PDF was already validated)
    if pdf_hash in validation_cache:
        print(f"Cache hit for {pdf_hash[:12]}...")
        result = validation_cache[pdf_hash]
    else:
        result = await validate_with_ai(text, expected_amount)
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

    # 6. Sign the hash — proves this server validated the document
    msg    = encode_defunct(hexstr=pdf_hash)
    signed = Account.sign_message(msg, private_key=PRIVATE_KEY)

    return {
        "valid":      True,
        "hash":       pdf_hash,
        "signature":  signed.signature.hex(),
        "confidence": result.get("confidence"),
        "extracted": {
            "shipper":     result.get("shipper"),
            "consignee":   result.get("consignee"),
            "goods":       result.get("goods_description"),
            "amount":      result.get("amount_found"),
            "fraud_flags": result.get("fraud_flags", []),
        },
    }


@app.get("/health")
def health():
    return {
        "status":         "ok",
        "model":          GEMINI_MODEL,
        "ai_enabled":     bool(GEMINI_API_KEY),
        "min_confidence": MIN_CONFIDENCE,
    }