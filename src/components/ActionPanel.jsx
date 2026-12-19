import React from "react";
import { useTranslation } from "../i18n";

export default function ActionPanel({
  depositAmount,
  setDepositAmount,
  sellerAddress,
  setSellerAddress,
  deadlineDays,
  setDeadlineDays,
  blFile,
  onBLFileChange,
  withdrawId,
  setWithdrawId,
  currentShipmentId,
  status,
  isValidatedByAI,
  onDeposit,
  onSubmitBL,
  onWithdraw,
  onRefund,
  canRefund,
  canWithdraw,
  withdrawLocked,
  isSeller,
  pendingAction,
}) {
  const { t } = useTranslation();
  const isPending = pendingAction.length > 0;
  const isDepositing = pendingAction === "deposit";
  const isSubmittingBL =
    pendingAction === "submitBL" ||
    pendingAction === "aiValidation" ||
    pendingAction === "blockchainSignature";
  const isRefunding = pendingAction === "refund";
  const isWithdrawing = pendingAction === "withdraw";

  // Show withdraw ONLY if: AI validated + connected account IS the seller + shipment still active
  const shouldShowWithdraw = isValidatedByAI === true && isSeller === true && Number(status) === 1;

  // Show "not seller" warning only when BL can meaningfully be submitted
  // (shipment exists, not yet validated, and current user is NOT the seller)
  const canSubmitBL = !currentShipmentId || isSeller === true || isSeller === undefined;
  const submitBLDisabled = isPending || !canSubmitBL;
  const notSellerWarning =
    currentShipmentId && isSeller === false && !isValidatedByAI
      ? "Only the seller of this shipment can submit the Bill of Lading."
      : null;

  const displayId = withdrawId || currentShipmentId || "";
  const submitLabel =
    pendingAction === "aiValidation"
      ? "Analyse IA en cours..."
      : pendingAction === "blockchainSignature"
        ? "Signature Blockchain..."
        : t("actions.uploading");

  return (
    <div className="action-panel card">
      <h2>{t("actions.center")}</h2>
      <div className="sections">
        <div className="section">
          <h3>{t("actions.importer")}</h3>
          <label>
            {t("actions.sellerAddress")}
            <input
              type="text"
              value={sellerAddress}
              onChange={(e) => setSellerAddress(e.target.value)}
              placeholder="0x..."
            />
          </label>
          <label>
            {t("actions.amountEth")}
            <input
              type="number"
              value={depositAmount}
              min="0"
              step="0.01"
              onChange={(e) => setDepositAmount(e.target.value)}
            />
          </label>
          <label>
            {t("actions.deadlineDays")}
            <input
              type="number"
              value={deadlineDays}
              min="1"
              step="1"
              onChange={(e) => setDeadlineDays(e.target.value)}
            />
          </label>
          <button onClick={onDeposit} disabled={isPending} className="btn primary">
            {isDepositing ? (
              <span className="btn-loading">
                <span className="spinner" aria-hidden="true" />
                {t("ui.loading")}
              </span>
            ) : (
              t("actions.depositFunds")
            )}
          </button>

          {canRefund ? (
            <div className="contract-inline-alert" style={{ marginTop: "20px" }}>
              <div style={{ marginBottom: "10px" }}>
                {t("actions.refundAvailable")} (#{currentShipmentId})
              </div>
              <button onClick={onRefund} disabled={isPending} className="btn secondary">
                {isRefunding ? t("ui.loading") : t("actions.refund")}
              </button>
            </div>
          ) : null}
        </div>

        <div className="section">
          <h3>{t("actions.exporter")}</h3>
          <label className="file-upload">
            <span>{t("actions.uploadPdf")}</span>
            <input type="file" accept="application/pdf,.pdf" onChange={onBLFileChange} />
          </label>
          <div className="file-upload-meta">
            <strong>{t("actions.selectedFile")}:</strong> {blFile?.name || t("actions.noFileSelected")}
          </div>

          {notSellerWarning && (
            <div
              className="contract-inline-alert"
              style={{ marginBottom: "8px" }}
            >
              {notSellerWarning}
            </div>
          )}

          <button onClick={onSubmitBL} disabled={submitBLDisabled} className="btn primary">
            {isSubmittingBL ? (
              <span className="btn-loading">
                <span className="spinner" aria-hidden="true" />
                {submitLabel}
              </span>
            ) : (
              t("actions.uploadAndSubmit")
            )}
          </button>

          {shouldShowWithdraw ? (
            <div
              className="withdraw-box"
              style={{
                marginTop: "20px",
                padding: "15px",
                border: "2px solid #22c55e",
                borderRadius: "8px",
                backgroundColor: "rgba(34, 197, 94, 0.1)",
              }}
            >
              <h4 style={{ color: "#22c55e", marginBottom: "10px" }}>{t("actions.cashOut")}</h4>
              <label>
                {t("actions.shipmentIdWithdraw")}
                <input
                  type="text"
                  value={displayId}
                  onChange={(e) => setWithdrawId(e.target.value)}
                  placeholder="ID"
                />
              </label>

              <button
                onClick={onWithdraw}
                disabled={isPending || withdrawLocked || !canWithdraw}
                className={`btn secondary ${!withdrawLocked && canWithdraw && !isPending ? "golden-glow" : ""}`}
                style={{ width: "100%", marginTop: "10px" }}
              >
                {isWithdrawing ? (
                  <span className="btn-loading">
                    <span className="spinner" aria-hidden="true" />
                    {t("ui.loading")}
                  </span>
                ) : (
                  "CONFIRM WITHDRAWAL"
                )}
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}