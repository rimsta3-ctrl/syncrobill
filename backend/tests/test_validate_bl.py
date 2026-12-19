import hashlib

import pytest
from conftest import BUYER, DEADLINE, SELLER, SIGNER
from eth_account import Account
from eth_account.messages import encode_defunct
from web3 import Web3

import main

PDF = b"%PDF-1.4 test document"
HALF_ETH = Web3.to_wei("0.5", "ether")


@pytest.fixture(autouse=True)
def ai(monkeypatch):
    """Replaces PDF extraction and the AI, and records the amounts it was asked about."""
    calls = []

    async def validate(text, expected_amount):
        calls.append(expected_amount)
        return {"is_valid": True, "confidence": 0.95, "validated_by": "test"}

    monkeypatch.setattr(main, "extract_text_from_pdf", lambda _: "Bill of Lading")
    monkeypatch.setattr(main, "validate_document", validate)
    main.validation_cache.clear()
    return calls


def post(client, shipment_id=1, name="bl.pdf"):
    return client.post("/validate-bl", data={"shipment_id": shipment_id},
                       files={"file": (name, PDF, "application/pdf")})


def recover(signature, shipment_id, doc_hash, value):
    digest = Web3.solidity_keccak(["uint256", "bytes32", "uint256"], [shipment_id, doc_hash, value])
    return Account.recover_message(encode_defunct(primitive=digest), signature=signature)


def test_signature_is_bound_to_shipment_hash_and_value(client):
    body = post(client).json()
    assert body["hash"] == "0x" + hashlib.sha256(PDF).hexdigest()
    assert body["signature"].startswith("0x") and len(body["signature"]) == 132

    doc_hash = bytes.fromhex(body["hash"][2:])
    assert recover(body["signature"], 1, doc_hash, HALF_ETH) == SIGNER
    assert recover(body["signature"], 2, doc_hash, HALF_ETH) != SIGNER
    assert recover(body["signature"], 1, doc_hash, HALF_ETH + 1) != SIGNER
    assert recover(body["signature"], 1, b"\x00" * 32, HALF_ETH) != SIGNER


def test_signature_vector_shared_with_the_contract_tests():
    """test/Syncrobil.js submits this same signature to the real contract."""
    signature = main.sign_document(1, "ab" * 32, 10**18)
    assert signature == (
        "0xc16d9a5879ded948fc365970f116525062cfbd452c7018211636c6f300f5da3a29"
        "676d134e908d79b21b5831025f4ee184363169d1cfa88cdef4c4075d4400321b"
    )


def test_amount_comes_from_the_contract(client, ai):
    post(client)
    assert ai == [0.5]


def test_cached_verdict_is_not_reused_for_another_amount(client, provider, ai):
    provider.shipments.append((BUYER, SELLER, 10**18, 1, b"\x00" * 32, False, DEADLINE))
    post(client, 1)
    post(client, 1)
    post(client, 3)
    assert ai == [0.5, 1.0]


def test_rejected_document_is_not_signed(client, monkeypatch):
    async def reject(text, expected_amount):
        return {"is_valid": False, "confidence": 0.9, "rejection_reason": "No consignee"}

    monkeypatch.setattr(main, "validate_document", reject)
    response = post(client)
    assert response.status_code == 400
    assert "signature" not in response.text


def test_low_confidence_is_rejected(client, monkeypatch):
    async def unsure(text, expected_amount):
        return {"is_valid": True, "confidence": 0.6}

    monkeypatch.setattr(main, "validate_document", unsure)
    assert post(client).status_code == 400


def test_unknown_shipment_is_404(client, ai):
    assert post(client, 99).status_code == 404
    assert ai == []


def test_released_shipment_is_409(client, ai):
    assert post(client, 2).status_code == 409
    assert ai == []


def test_expired_shipment_is_409(client, provider, ai):
    provider.shipments = [(BUYER, SELLER, HALF_ETH, 1, b"\x00" * 32, False, 1)]
    assert post(client).status_code == 409
    assert ai == []


def test_chain_down_is_503(client, provider):
    provider.mode = "down"
    assert post(client).status_code == 503


def test_only_pdf_files_are_accepted(client):
    assert post(client, name="bl.txt").status_code == 400
