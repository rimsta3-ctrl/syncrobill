"""
validators.py — AI validation logic for SyncroBill
Chain of responsibility: Gemini → Groq → keyword fallback
"""

import asyncio
import json
import os
import re

import google.generativeai as genai
from groq import Groq

# ── Config ─────────────────────────────────────────────────────────────────

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY")
GEMINI_MODEL   = "gemini-2.5-flash"

GROQ_API_KEY   = os.getenv("GROQ_API_KEY")
GROQ_MODEL     = os.getenv("GROQ_MODEL", "llama-3.3-70b-versatile")

if GEMINI_API_KEY:
    genai.configure(api_key=GEMINI_API_KEY)

# ── Shared prompt builder ──────────────────────────────────────────────────

def build_prompt(text: str, expected_amount: float) -> str:
    return f"""You are a trade finance document validator. Analyze the following document and determine if it is a valid Bill of Lading.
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


def parse_json_response(raw: str) -> dict:
    """Strip markdown fences and parse JSON from model output."""
    cleaned = re.sub(r"```json|```", "", raw).strip()
    return json.loads(cleaned)


# ── Gemini ─────────────────────────────────────────────────────────────────

async def validate_with_gemini(text: str, expected_amount: float) -> dict:
    if not GEMINI_API_KEY:
        raise RuntimeError("GEMINI_API_KEY not set")

    prompt = build_prompt(text, expected_amount)
    model  = genai.GenerativeModel(GEMINI_MODEL)
    loop   = asyncio.get_event_loop()

    response = await loop.run_in_executor(
        None,
        lambda: model.generate_content(prompt)
    )
    return parse_json_response(response.text.strip())


# ── Groq ───────────────────────────────────────────────────────────────────

async def validate_with_groq(text: str, expected_amount: float) -> dict:
    if not GROQ_API_KEY:
        raise RuntimeError("GROQ_API_KEY not set")

    prompt = build_prompt(text, expected_amount)
    client = Groq(api_key=GROQ_API_KEY)
    loop   = asyncio.get_event_loop()

    response = await loop.run_in_executor(
        None,
        lambda: client.chat.completions.create(
            model=GROQ_MODEL,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.1,
        )
    )
    raw = response.choices[0].message.content.strip()
    return parse_json_response(raw)


# ── Keyword fallback ───────────────────────────────────────────────────────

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
        "validated_by":      "keyword_fallback",
    }


# ── Main entry point: Gemini → Groq → keyword ─────────────────────────────

async def validate_document(text: str, expected_amount: float) -> dict:
    """
    Try Gemini first. If it fails for any reason, try Groq.
    If Groq also fails, fall back to keyword matching.
    Always returns a valid result dict — never raises.
    """

    # 1. Try Gemini
    if GEMINI_API_KEY:
        try:
            result = await validate_with_gemini(text, expected_amount)
            result["validated_by"] = "gemini"
            print(f"Validated by Gemini (confidence: {result.get('confidence')})")
            return result
        except json.JSONDecodeError as e:
            print(f"Gemini returned unparseable JSON: {e} — trying Groq")
        except Exception as e:
            print(f"Gemini failed: {e} — trying Groq")
    else:
        print("No GEMINI_API_KEY — skipping Gemini")

    # 2. Try Groq
    if GROQ_API_KEY:
        try:
            result = await validate_with_groq(text, expected_amount)
            result["validated_by"] = "groq"
            print(f"Validated by Groq (confidence: {result.get('confidence')})")
            return result
        except json.JSONDecodeError as e:
            print(f"Groq returned unparseable JSON: {e} — falling back to keywords")
        except Exception as e:
            print(f"Groq failed: {e} — falling back to keywords")
    else:
        print("No GROQ_API_KEY — skipping Groq")

    # 3. Keyword fallback
    print("Using keyword fallback")
    return fallback_keyword_check(text, expected_amount)