"""Mocked web3 provider: answers eth_call from an in-memory contract, no node needed."""

import os

import pytest
import requests
from eth_abi import decode, encode
from eth_account import Account
from fastapi.testclient import TestClient
from web3 import Web3
from web3.providers.base import BaseProvider

# Throwaway key, set before main is imported so that a real backend/.env is never used
TEST_KEY = "0x" + "11" * 32
os.environ["SYNCROBILL_SIGNER_PRIVATE_KEY"] = TEST_KEY
os.environ["MIN_CONFIDENCE"] = "0.75"

from chain import ChainReader, get_chain  # noqa: E402
from main import app  # noqa: E402

CONTRACT = "0x5FbDB2315678afecb367f032d93F642f64180aa3"
SIGNER   = Account.from_key(TEST_KEY).address
BUYER    = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
SELLER   = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
SHIPMENT_TYPES = ["address", "address", "uint256", "uint8", "bytes32", "bool", "uint256"]
DEADLINE       = 4102444800  # 2100-01-01


def selector(signature: str) -> str:
    return Web3.keccak(text=signature)[:4].hex().removeprefix("0x")


class FakeContractProvider(BaseProvider):
    def __init__(self):
        super().__init__()
        self.shipments = []       # one tuple per shipment, in SHIPMENT_TYPES order
        self.mode = "ok"          # "down": node unreachable, "no_contract": empty address

    def make_request(self, method, params):
        if self.mode == "down":
            raise requests.ConnectionError("http://node/secret-api-key")
        if method == "eth_chainId":
            return self.reply("0x7a69")
        if method == "eth_getCode":  # web3 asks for it when a call returns nothing
            return self.reply("0x")
        assert method == "eth_call", f"unexpected RPC call {method}"
        if self.mode == "no_contract":
            return self.reply("0x")

        data = params[0]["data"].removeprefix("0x")
        call, args = data[:8], bytes.fromhex(data[8:])
        if call == selector("shipmentCount()"):
            return self.reply(encode(["uint256"], [len(self.shipments)]))
        if call == selector("shipments(uint256)"):
            (shipment_id,) = decode(["uint256"], args)
            return self.reply(encode(SHIPMENT_TYPES, self.shipments[shipment_id - 1]))
        if call == selector("escrowBalance()"):
            return self.reply(encode(["uint256"], [sum(s[2] for s in self.shipments if s[3] == 1)]))
        if call == selector("serverSigner()"):
            return self.reply(encode(["address"], [SIGNER]))
        raise AssertionError(f"unexpected selector {call}")

    @staticmethod
    def reply(result):
        if isinstance(result, bytes):
            result = "0x" + result.hex()
        return {"jsonrpc": "2.0", "id": 1, "result": result}


@pytest.fixture
def provider():
    fake = FakeContractProvider()
    fake.shipments = [
        (BUYER, SELLER, Web3.to_wei("0.5", "ether"), 1, b"\x00" * 32, False, DEADLINE),
        (BUYER, SELLER, Web3.to_wei("1.25", "ether"), 2, b"\xab" * 32, True, DEADLINE),
    ]
    return fake


@pytest.fixture
def client(provider):
    reader = ChainReader(Web3(provider), CONTRACT)
    app.dependency_overrides[get_chain] = lambda: reader
    app.state.limiter.reset()
    yield TestClient(app)
    app.dependency_overrides.clear()
