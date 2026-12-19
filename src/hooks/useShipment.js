import { useState, useEffect, useCallback, useRef } from "react";
import { getBytes, parseEther, isAddress } from "ethers";
import { EXPECTED_NETWORK_NAME, getContract } from "../utils/blockchain";
import { API_URL, getShipment, listShipments, waitForShipment } from "../utils/api";

const EMPTY_BYTES32 = `0x${"0".repeat(64)}`;
const BL_VALIDATION_API_URL =
  import.meta.env.VITE_BL_API_URL || `${API_URL}/validate-bl`;

// FIX: timeout for AI backend call (30 seconds)
const BL_API_TIMEOUT_MS = 30_000;

const normalizeHash = (value = "") =>
  !value || value === EMPTY_BYTES32 ? "" : value;

const wait = (ms = 450) => new Promise((res) => window.setTimeout(res, ms));

/**
 * fetchWithTimeout — wraps fetch() with an AbortController timeout.
 * Throws a user-friendly error if the backend is unreachable or too slow.
 */
async function fetchWithTimeout(url, options = {}, timeoutMs = BL_API_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    return response;
  } catch (err) {
    if (err.name === "AbortError") {
      throw new Error(`AI validation service timed out after ${timeoutMs / 1000}s. Please try again.`);
    }
    throw err;
  } finally {
    window.clearTimeout(timer);
  }
}

// FastAPI sends `detail` as a string, an object or a list: always show text
function describeValidationError(detail) {
  if (typeof detail === "string") return detail;
  return [detail?.message, detail?.reason].filter(Boolean).join(": ") || "AI validation service unavailable.";
}

const EMPTY_SHIPMENT = {
  id: "",
  status: 0,
  blHash: "",
  isValidatedByAI: false,
  depositedAmount: "0",
  buyer: "",
  seller: "",
  deadline: 0,     // Unix timestamp, 0 while unknown
  refunded: false,
};

/**
 * useShipment
 *
 * Responsabilités :
 *   - Lecture de l'état d'un shipment via l'API REST du backend
 *   - createShipment (deposit)
 *   - submitBL  (validation IA + signature on-chain)
 *   - withdraw (vendeur) et refund (acheteur, après la date limite)
 *   - Écoute de l'event on-chain BLValidated
 *
 * Ce hook ne sait rien de Supabase (il expose des callbacks
 * optionnels `onDepositSuccess`, `onBLSuccess`, `onWithdrawSuccess`, `onRefundSuccess`
 * que Terminal branche sur useSupabase).
 */
export function useShipment({
  provider,
  signer,
  networkOk,
  account,
  onDepositSuccess,
  onBLSuccess,
  onWithdrawSuccess,
  onRefundSuccess,
} = {}) {
  const [shipment, setShipment] = useState(EMPTY_SHIPMENT);
  const [escrowBalance,  setEscrowBalance]  = useState("0");
  const [pendingAction,  setPendingAction]  = useState("");
  const [loadingContract, setLoadingContract] = useState(false);
  const [withdrawLocked, setWithdrawLocked] = useState(false);
  const [forceClosedStep, setForceClosedStep] = useState(false);
  const [showCompletionPopup, setShowCompletionPopup] = useState(false);
  const [error,   setError]   = useState("");
  const [message, setMessage] = useState("");
  const previousShipmentIdRef = useRef("");
  const readErrorRef = useRef(null); // last error shown by refresh()

  // ---------- helpers ----------

  const applyShipmentState = useCallback(({
    id = "",
    status: s = 0,
    blHash: h = "",
    isValidatedByAI: ai = false,
    depositedAmount: amt = "0",
    buyer = "",
    seller: sel = "",
    deadline = 0,
    refunded = false,
  } = {}) => {
    setShipment({
      id:              id ? String(id) : "",
      status:          Number(s ?? 0),
      blHash:          normalizeHash(h),
      isValidatedByAI: Boolean(ai),
      depositedAmount: String(amt ?? "0"),
      buyer:           buyer ? buyer.toLowerCase() : "",
      seller:          sel ? sel.toLowerCase() : "",
      deadline,
      refunded,
    });
  }, []);

  const showShipment = useCallback((shipmentId, data) => {
    applyShipmentState({
      id:              shipmentId,
      status:          data?.state,
      blHash:          data?.billOfLadingHash,
      isValidatedByAI: data?.isValidatedByAI,
      depositedAmount: data?.value,
      buyer:           data?.buyer,
      seller:          data?.seller,
      deadline:        data?.deadline,
      refunded:        data?.state === 3, // the contract uses Inactive for refunds only
    });
    setEscrowBalance(data?.state === 1 ? data.value : "0");
  }, [applyShipmentState]);

  // Reads go through the REST API. An id that does not exist yet is shown as empty.
  const fetchShipment = useCallback(async (shipmentId) => {
    if (!shipmentId || Number(shipmentId) < 1) {
      applyShipmentState();
      return null;
    }
    const data = await getShipment(shipmentId);
    showShipment(shipmentId, data);
    return data;
  }, [applyShipmentState, showShipment]);

  // Latest active shipment where the account is the seller, else the latest one it created
  const findLatestRelevantShipmentId = useCallback(async (walletAccount) => {
    const me       = walletAccount.toLowerCase();
    const newest   = (await listShipments()).reverse();
    const asSeller = newest.find((s) => s.seller.toLowerCase() === me && s.state === 1);
    const asBuyer  = newest.find((s) => s.buyer.toLowerCase() === me);
    return String((asSeller || asBuyer)?.id ?? "");
  }, []);

  // ---------- refresh (called externally too) ----------

  const refresh = useCallback(async (overrideId = "") => {
    if (!provider || !signer) return;
    try {
      setLoadingContract(true);
      let targetId = overrideId;

      if (!targetId && account) {
        const latestRelevantId = await findLatestRelevantShipmentId(account);
        if (latestRelevantId) {
          targetId = latestRelevantId;
        }
      }

      if (!targetId) {
        targetId = shipment.id;
      }

      if (!targetId) {
        applyShipmentState();
        setEscrowBalance("0");
        return;
      }

      if (Number(targetId) <= 0) { applyShipmentState(); return; }

      const dismissed =
        localStorage.getItem(`syncrobill_closed_${targetId}`) === "true";

      if (dismissed) {
        const nextId = String(Number(targetId) + 1);
        applyShipmentState({ id: nextId });
        setEscrowBalance("0");
        setForceClosedStep(false);
        setWithdrawLocked(false);
        return;
      }

      await fetchShipment(targetId);
      setError((cur) => (cur === readErrorRef.current ? "" : cur));
    } catch (err) {
      // Keep the last known state on screen: the next refresh may succeed
      console.error(err);
      readErrorRef.current = err.message;
      setError(err.message);
    } finally {
      setLoadingContract(false);
    }
  }, [
    provider,
    signer,
    account,
    shipment.id,
    applyShipmentState,
    fetchShipment,
    findLatestRelevantShipmentId,
  ]);

  // ---------- prepareNextShipment ----------

  const prepareNextShipment = useCallback(async (fromId = "", explicitNextId = "") => {
    const base   = Number(fromId || shipment.id || 0);
    const nextId = explicitNextId || (base > 0 ? String(base + 1) : "1");

    setShowCompletionPopup(false);
    setForceClosedStep(false);
    setWithdrawLocked(false);
    setPendingAction("");
    setMessage("");
    setError("");
    setEscrowBalance("0");
    applyShipmentState({ id: nextId, status: 0, seller: "", isValidatedByAI: false, blHash: "", depositedAmount: "0" });
  }, [shipment.id, applyShipmentState]);

  const handleCompletionPopupClose = useCallback(() => {
    const closedId = shipment.id;
    localStorage.setItem(`syncrobill_closed_${closedId}`, "true");
    setShowCompletionPopup(false);
    setForceClosedStep(true);
    setShipment((cur) => ({ ...cur, status: 3 }));
    window.setTimeout(() => prepareNextShipment(closedId), 3000);
  }, [shipment.id, prepareNextShipment]);

  // ---------- deposit ----------

  const deposit = async ({ sellerAddress, depositAmount, deadlineDays }) => {
    if (pendingAction) return;
    if (!provider)  return setError("Connect your wallet first.");
    if (!networkOk) return setError(`Wrong network. Switch to ${EXPECTED_NETWORK_NAME}.`);
    if (!depositAmount || Number(depositAmount) <= 0)
      return setError("Enter a valid ETH amount.");
    if (!sellerAddress || !isAddress(sellerAddress))
      return setError("Enter a valid seller address.");
    if (!(Number(deadlineDays) > 0))
      return setError("Enter a deadline of at least one day.");

    setPendingAction("deposit");
    setError("");
    setMessage("Sending deposit…");

    try {
      const contract = getContract(signer);
      const buyer    = await signer.getAddress();
      const deadline = Math.floor(Date.now() / 1000 + Number(deadlineDays) * 86_400);
      const tx       = await contract.createShipment(sellerAddress, deadline, {
        value: parseEther(depositAmount.toString()),
      });
      const receipt  = await tx.wait();

      // The id comes from this transaction's own event, not from the global counter
      const created = receipt.logs
        .map((log) => contract.interface.parseLog(log))
        .find((event) => event?.name === "ShipmentCreated");
      const shipmentId = created.args.id.toString();

      applyShipmentState({ id: shipmentId, status: 1, depositedAmount: depositAmount });
      setMessage(`Shipment #${shipmentId} created.`);

      await waitForShipment(shipmentId, () => true).catch(() => null);
      await onDepositSuccess?.({ shipmentId, buyer, sellerAddress, depositAmount });
      await refresh(shipmentId);
    } catch (err) {
      const msg =
        err?.code === 4001
          ? "Transaction rejected in MetaMask."
          : err?.message?.toLowerCase().includes("insufficient funds")
          ? "Not enough SepoliaETH."
          : err?.shortMessage || err?.message || "Deposit failed.";
      setError(msg);
    } finally {
      setPendingAction("");
    }
  };

  // ---------- submitBL ----------

  const submitBL = async ({ blFile, currentShipmentId }) => {
    if (!signer)    return setError("Connect your wallet first.");
    if (!networkOk) return setError(`Wrong network. Switch to ${EXPECTED_NETWORK_NAME}.`);
    if (!blFile || blFile.type !== "application/pdf")
      return setError("Please select a valid PDF file.");

    const shipmentId = currentShipmentId || shipment.id;
    if (!shipmentId || Number(shipmentId) < 1)
      return setError("No active shipment found.");

    setPendingAction("aiValidation");
    setError("");
    setMessage("AI analysis in progress…");

    try {
      // 1 — call FastAPI backend, which reads the expected amount from the contract
      const formData = new FormData();
      formData.append("file",        blFile);
      formData.append("shipment_id", shipmentId);

      // FIX: use fetchWithTimeout to avoid infinite loading if backend is slow/down
      const validationResponse = await fetchWithTimeout(BL_VALIDATION_API_URL, {
        method: "POST",
        body:   formData,
      });

      let validationResult = null;
      try {
        validationResult = await validationResponse.json();
      } catch {
        validationResult = null;
      }

      if (!validationResponse.ok) {
        return setError(describeValidationError(validationResult?.detail));
      }
      if (!validationResult?.valid) {
        return setError(
          validationResult?.metadata?.validation_errors?.join(" ") || "AI rejected the document."
        );
      }

      const { hash: hashHex, signature: signatureHex } = validationResult;

      if (!hashHex || !signatureHex)
        throw new Error("Validation service returned incomplete payload.");
      if (!/^0x[a-fA-F0-9]{64}$/.test(hashHex))
        throw new Error("Invalid bytes32 hash from validation service.");

      // 2 — submit on-chain (WRITE — now we need the signer → MetaMask opens here)
      setPendingAction("blockchainSignature");
      setMessage("Blockchain signature…");

      const writeContract = getContract(signer);
      const tx      = await writeContract.submitBL(BigInt(shipmentId), hashHex, getBytes(signatureHex));
      await tx.wait();

      setShipment((cur) => ({
        ...cur,
        blHash:          normalizeHash(hashHex),
        isValidatedByAI: true,
        status:          Math.max(Number(cur.status ?? 0), 1),
      }));

      showShipment(shipmentId, await waitForShipment(shipmentId, (cur) => cur.isValidatedByAI));

      setMessage(`Bill of Lading submitted for shipment #${shipmentId}.`);
      await onBLSuccess?.({ shipmentId, hashHex, blFile });
    } catch (err) {
      const msg =
        err?.code === 4001
          ? "Transaction rejected in MetaMask."
          : err?.message || "B/L submission failed.";
      setError(msg);
    } finally {
      setPendingAction("");
    }
  };

  // ---------- withdraw ----------

  const withdraw = async ({ withdrawId }) => {
    const targetId = (withdrawId || shipment.id || "").toString();

    if (!signer)    return setError("Connect your wallet first.");
    if (!networkOk) return setError(`Wrong network. Switch to ${EXPECTED_NETWORK_NAME}.`);
    if (!targetId || Number(targetId) < 1)
      return setError("Enter a valid shipment ID.");

    setPendingAction("withdraw");
    setError("");
    setMessage("Sending withdrawal…");

    try {
      const contract = getContract(signer);
      const tx       = await contract.withdraw(Number(targetId));
      await tx.wait();

      setWithdrawLocked(true);
      setForceClosedStep(false);
      setShipment((cur) => ({ ...cur, status: 2 }));
      setEscrowBalance("0");
      setPendingAction("");

      window.setTimeout(() => setShowCompletionPopup(true), 150);
      window.setTimeout(async () => {
        setMessage("Withdrawal confirmed.");
        await onWithdrawSuccess?.({ shipmentId: targetId });
      }, 1000);
    } catch (err) {
      const msg =
        err?.code === 4001
          ? "Transaction rejected in MetaMask."
          : err?.message?.toLowerCase().includes("insufficient funds")
          ? "Not enough SepoliaETH for gas."
          : err?.shortMessage || err?.message || "Withdrawal failed.";
      setError(msg);
      setPendingAction("");
    }
  };

  // ---------- refund ----------

  const refund = async () => {
    const targetId = shipment.id;

    if (!signer)    return setError("Connect your wallet first.");
    if (!networkOk) return setError(`Wrong network. Switch to ${EXPECTED_NETWORK_NAME}.`);

    setPendingAction("refund");
    setError("");
    setMessage("Sending refund request…");

    try {
      const tx = await getContract(signer).refund(BigInt(targetId));
      await tx.wait();

      setMessage(`Shipment #${targetId} refunded.`);
      showShipment(targetId, await waitForShipment(targetId, (cur) => cur.state === 3));
      await onRefundSuccess?.({ shipmentId: targetId });
    } catch (err) {
      setError(
        err?.code === 4001 || err?.code === "ACTION_REJECTED"
          ? "Transaction rejected in MetaMask."
          : err?.shortMessage || err?.message || "Refund failed."
      );
    } finally {
      setPendingAction("");
    }
  };

  // ---------- reset state when the connected account changes ----------
  // Without this, shipment.id from the previous account stays in state and
  // refresh() reuses it, bypassing the event-based lookup and showing
  // the wrong shipment to the newly connected account.
  useEffect(() => {
    applyShipmentState();
    setEscrowBalance("0");
    setWithdrawLocked(false);
    setForceClosedStep(false);
    setShowCompletionPopup(false);
    setPendingAction("");
    setError("");
    setMessage("");
  }, [account, applyShipmentState]);

  useEffect(() => {
    const previousId = previousShipmentIdRef.current;
    const nextId = shipment.id || "";

    if (nextId && previousId && nextId !== previousId) {
      setWithdrawLocked(false);
      setForceClosedStep(false);
      setShowCompletionPopup(false);
      setPendingAction("");
      setEscrowBalance("0");
      setShipment((cur) => ({
        ...cur,
        status: Number(cur.status) > 1 ? 0 : Number(cur.status ?? 0),
      }));
    }

    previousShipmentIdRef.current = nextId;
  }, [shipment.id]);

  // ---------- on-chain event listener ----------

  useEffect(() => {
    if (!provider || !account) return;
    const contract = getContract(provider);
    if (!contract)  return;

    const handleBLValidated = async (...args) => {
      const validatedId = args[0];
      const id = validatedId?.toString?.() || "";
      if (!id) return;
      setMessage(`Shipment #${id} validated on-chain.`);
      await wait(250);
      await fetchShipment(id).catch(console.error);
    };

    const handleShipmentCreated = async (...args) => {
      const createdId = args[0];
      const id = createdId?.toString?.() || "";
      if (!id) return;

      const data = await waitForShipment(id, () => true).catch(() => null);
      const seller = data?.seller?.toLowerCase?.() || "";
      if (!seller || seller !== account.toLowerCase()) return;

      setMessage(`New shipment #${id} detected.`);
      await prepareNextShipment("", id);
      await wait(150);
      await fetchShipment(id).catch(console.error);
    };

    contract.on("ShipmentCreated", handleShipmentCreated);
    contract.on("BLValidated", handleBLValidated);
    return () => {
      contract.off("ShipmentCreated", handleShipmentCreated);
      contract.off("BLValidated", handleBLValidated);
    };
  }, [provider, account, fetchShipment, prepareNextShipment]);

  return {
    shipment,
    escrowBalance,
    pendingAction,
    loadingContract,
    withdrawLocked,
    forceClosedStep,
    showCompletionPopup,
    error,
    message,
    refresh,
    deposit,
    submitBL,
    withdraw,
    refund,
    prepareNextShipment,
    handleCompletionPopupClose,
    clearError:   () => setError(""),
    clearMessage: () => setMessage(""),
  };
}
