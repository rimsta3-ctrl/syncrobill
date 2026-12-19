// Client for the FastAPI backend. Contract state is read here; transactions are
// signed by the user's wallet and go through utils/blockchain.js.
export const API_URL = (import.meta.env.VITE_API_URL || "http://localhost:8000").replace(/\/+$/, "");

const API_TIMEOUT_MS = 15_000;

// Index = value of the `State` enum in the contract
const STATES = ["Created", "Locked", "Released", "Inactive"];

async function getJson(path) {
  let response;
  try {
    response = await fetch(`${API_URL}${path}`, { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  } catch {
    throw new Error(`Backend unreachable at ${API_URL}.`);
  }
  if (response.status === 404) return null;
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(typeof body?.detail === "string" ? body.detail : `Backend error ${response.status}.`);
  }
  return body;
}

const withNumericState = (shipment) => ({ ...shipment, state: STATES.indexOf(shipment.state) });

/** One shipment, or null if the id does not exist. `value` is in ETH. */
export async function getShipment(id) {
  const shipment = await getJson(`/shipments/${id}`);
  return shipment && withNumericState(shipment);
}

/** Every shipment, oldest first. */
export async function listShipments() {
  const body = await getJson("/shipments");
  return (body?.shipments ?? []).map(withNumericState);
}

/**
 * Reads a shipment until `isReady` accepts it. After a transaction the backend's
 * node can be a few seconds behind the wallet's node.
 */
export async function waitForShipment(id, isReady, attempts = 8) {
  for (let i = 1; ; i++) {
    const shipment = await getShipment(id);
    if ((shipment && isReady(shipment)) || i >= attempts) return shipment;
    await new Promise((resolve) => window.setTimeout(resolve, 1000));
  }
}
