"""
chain.py — read-only REST layer over the Syncrobil smart contract

Transactions that move funds stay in the browser, signed by the user in MetaMask.
"""

import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Literal

import requests
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from web3 import Web3
from web3.exceptions import Web3Exception

ABI_PATH     = Path(__file__).resolve().parent.parent / "src" / "abis" / "Syncrobil.json"
STATES       = ("Created", "Locked", "Released", "Inactive")  # enum State in the contract

# ── Response models ────────────────────────────────────────────────────────

class Shipment(BaseModel):
    id: int
    buyer: str
    seller: str
    value: str = Field(description="Deposited amount in ETH, as a decimal string to keep full precision",
                       examples=["0.5"])
    state: Literal["Created", "Locked", "Released", "Inactive"]
    billOfLadingHash: str = Field(description="SHA-256 of the B/L, all zeros until one is submitted")
    isValidatedByAI: bool
    deadline: int = Field(description="Unix timestamp after which the buyer can be refunded if no B/L was validated")


class ShipmentList(BaseModel):
    count: int
    shipments: list[Shipment]


class EscrowBalance(BaseModel):
    balance: str = Field(description="ETH held by the contract, as a decimal string", examples=["1.25"])


class ServerSigner(BaseModel):
    signer: str = Field(description="Address whose signature the contract accepts for a B/L")


class ErrorMessage(BaseModel):
    detail: str

# ── Contract access ────────────────────────────────────────────────────────

class ChainUnavailable(Exception):
    """The node cannot be reached, or there is no Syncrobil contract at the address."""


def wei_to_eth(wei: int) -> str:
    text = format(Decimal(Web3.from_wei(wei, "ether")), "f")
    return text.rstrip("0").rstrip(".") if "." in text else text


class ChainReader:
    def __init__(self, w3: Web3, contract_address: str):
        abi = json.loads(ABI_PATH.read_text(encoding="utf-8"))["abi"]
        self.contract = w3.eth.contract(address=Web3.to_checksum_address(contract_address), abi=abi)

    def _call(self, name: str, *args):
        try:
            return self.contract.functions[name](*args).call()
        # requests errors: node down or timeout. Web3Exception: RPC error, or no contract there.
        except (requests.RequestException, OSError, Web3Exception) as e:
            # The error text may contain the RPC URL and its API key: log the type only
            print(f"Contract call {name} failed: {type(e).__name__}")
            raise ChainUnavailable from e

    def shipment_count(self) -> int:
        return self._call("shipmentCount")

    def _read_shipment(self, shipment_id: int) -> Shipment:
        buyer, seller, value, state, bl_hash, validated, deadline = self._call("shipments", shipment_id)
        return Shipment(
            id=shipment_id,
            buyer=buyer,
            seller=seller,
            value=wei_to_eth(value),
            state=STATES[state],
            billOfLadingHash="0x" + bytes(bl_hash).hex(),
            isValidatedByAI=validated,
            deadline=deadline,
        )

    def shipment(self, shipment_id: int) -> Shipment | None:
        """None if the id was never created (ids go from 1 to shipmentCount)."""
        if not 1 <= shipment_id <= self.shipment_count():
            return None
        return self._read_shipment(shipment_id)

    def all_shipments(self) -> list[Shipment]:
        ids = range(1, self.shipment_count() + 1)
        with ThreadPoolExecutor(max_workers=8) as pool:
            return list(pool.map(self._read_shipment, ids))

    def escrow_balance(self) -> str:
        return wei_to_eth(self._call("escrowBalance"))

    def server_signer(self) -> str:
        return self._call("serverSigner")


@lru_cache(maxsize=1)
def _create_reader(rpc_url: str, contract_address: str) -> ChainReader:
    w3 = Web3(Web3.HTTPProvider(rpc_url, request_kwargs={"timeout": 10}))
    return ChainReader(w3, contract_address)


def get_chain() -> ChainReader:
    """FastAPI dependency. The tests override it with a mocked provider."""
    rpc_url, address = os.getenv("RPC_URL"), os.getenv("CONTRACT_ADDRESS")
    if not rpc_url or not Web3.is_address(address):
        raise HTTPException(status_code=503, detail="RPC_URL or CONTRACT_ADDRESS is missing or invalid")
    return _create_reader(rpc_url, address)



def require_open_shipment(chain: ChainReader, shipment_id: int) -> Shipment:
    """The shipment, or an HTTP error if the contract would refuse a B/L for it."""
    shipment = chain.shipment(shipment_id)
    if shipment is None:
        raise HTTPException(status_code=404, detail=f"Shipment {shipment_id} not found")
    if shipment.state != "Locked":
        raise HTTPException(status_code=409, detail=f"Shipment {shipment_id} is not awaiting a Bill of Lading")
    if time.time() > shipment.deadline:
        raise HTTPException(status_code=409, detail=f"The deadline of shipment {shipment_id} has passed")
    return shipment

# ── Routes ─────────────────────────────────────────────────────────────────

router = APIRouter(
    tags=["contract"],
    responses={503: {"model": ErrorMessage, "description": "Blockchain node or contract unreachable"}},
)


@router.get("/shipments", response_model=ShipmentList)
def list_shipments(chain: ChainReader = Depends(get_chain)):
    """Every shipment recorded in the contract, oldest first."""
    shipments = chain.all_shipments()
    return ShipmentList(count=len(shipments), shipments=shipments)


@router.get("/shipments/{shipment_id}", response_model=Shipment,
            responses={404: {"model": ErrorMessage, "description": "Unknown shipment id"}})
def get_shipment(shipment_id: int, chain: ChainReader = Depends(get_chain)):
    """State of one shipment."""
    shipment = chain.shipment(shipment_id)
    if shipment is None:
        raise HTTPException(status_code=404, detail=f"Shipment {shipment_id} not found")
    return shipment


@router.get("/escrow/balance", response_model=EscrowBalance)
def get_escrow_balance(chain: ChainReader = Depends(get_chain)):
    """Total ETH currently held by the contract."""
    return EscrowBalance(balance=chain.escrow_balance())


@router.get("/signer", response_model=ServerSigner)
def get_signer(chain: ChainReader = Depends(get_chain)):
    """Current `serverSigner` of the contract."""
    return ServerSigner(signer=chain.server_signer())
