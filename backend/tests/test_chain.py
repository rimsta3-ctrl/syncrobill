import pytest
from conftest import BUYER, DEADLINE, SELLER, SIGNER

from chain import get_chain, wei_to_eth
from main import app

ENDPOINTS = ["/shipments", "/shipments/1", "/escrow/balance", "/signer"]


def test_get_shipment(client):
    response = client.get("/shipments/1")
    assert response.status_code == 200
    body = response.json()
    assert body["id"] == 1
    assert body["buyer"] == BUYER
    assert body["seller"] == SELLER
    assert body["value"] == "0.5"
    assert body["state"] == "Locked"
    assert body["billOfLadingHash"] == "0x" + "00" * 32
    assert body["isValidatedByAI"] is False
    assert body["deadline"] == DEADLINE


def test_get_released_shipment(client):
    body = client.get("/shipments/2").json()
    assert body["state"] == "Released"
    assert body["billOfLadingHash"] == "0x" + "ab" * 32
    assert body["isValidatedByAI"] is True


@pytest.mark.parametrize("shipment_id", [0, -1, 3, 2**300])
def test_unknown_shipment_is_404(client, shipment_id):
    assert client.get(f"/shipments/{shipment_id}").status_code == 404


def test_non_numeric_id_is_422(client):
    assert client.get("/shipments/abc").status_code == 422


def test_list_shipments(client):
    body = client.get("/shipments").json()
    assert body["count"] == 2
    assert [s["id"] for s in body["shipments"]] == [1, 2]


def test_list_is_empty_on_a_new_contract(client, provider):
    provider.shipments = []
    assert client.get("/shipments").json() == {"count": 0, "shipments": []}


def test_escrow_balance(client):
    assert client.get("/escrow/balance").json() == {"balance": "0.5"}


def test_signer(client):
    assert client.get("/signer").json() == {"signer": SIGNER}


@pytest.mark.parametrize("mode", ["down", "no_contract"])
@pytest.mark.parametrize("path", ENDPOINTS)
def test_chain_unavailable_is_503(client, provider, path, mode):
    provider.mode = mode
    response = client.get(path)
    assert response.status_code == 503
    assert "secret-api-key" not in response.text


def test_missing_configuration_is_503(client, monkeypatch):
    app.dependency_overrides.pop(get_chain)
    monkeypatch.delenv("RPC_URL", raising=False)
    monkeypatch.delenv("CONTRACT_ADDRESS", raising=False)
    assert client.get("/signer").status_code == 503


def test_openapi_documents_the_endpoints(client):
    paths = client.get("/openapi.json").json()["paths"]
    assert {"/shipments", "/shipments/{shipment_id}", "/escrow/balance", "/signer"} <= paths.keys()
    assert {"404", "503"} <= paths["/shipments/{shipment_id}"]["get"]["responses"].keys()


@pytest.mark.parametrize("wei, eth", [
    (0, "0"), (1, "0.000000000000000001"), (10**18, "1"), (100 * 10**18, "100"), (123456789012345678, "0.123456789012345678"),
])
def test_wei_to_eth(wei, eth):
    assert wei_to_eth(wei) == eth
