import React from "react";
import { useTranslation } from "../i18n";
import { EXPECTED_NETWORK_NAME, IS_SEPOLIA } from "../utils/blockchain";

function shortAddress(address) {
  if (!address) return "-";
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

export default function WalletStatus({ address, balance, networkOk, onConnect, error }) {
  const { t } = useTranslation();
  const isConnected = Boolean(address);
  const networkLabel = !isConnected
    ? "..."
    : networkOk
      ? (IS_SEPOLIA ? t("wallet.expectedNetwork") : EXPECTED_NETWORK_NAME)
      : t("wallet.wrongNetwork");

  return (
    <div className="wallet-status card">
      <div className="info balance">
        <strong>{t("wallet.balance")}:</strong> {balance} {IS_SEPOLIA ? "SEP" : "ETH"}
      </div>
      <div className="info network">
        <strong>{t("wallet.network")}:</strong>
        <span className="network-status">
          {networkLabel}
          {isConnected && networkOk ? (
            <span
              className="network-live-badge"
              aria-label={`${EXPECTED_NETWORK_NAME} live connection`}
              title={`${EXPECTED_NETWORK_NAME} live connection`}
            />
          ) : null}
        </span>
      </div>
      <div className="info">
        <strong>{t("wallet.address")}:</strong> {address ? shortAddress(address) : t("wallet.notConnected")}
      </div>
      {error && <div className="error">{error}</div>}
      {isConnected ? (
        <button className="btn connected" disabled>
          Connected
        </button>
      ) : (
        <button onClick={onConnect} className="btn">
          {t("wallet.connect")}
        </button>
      )}
    </div>
  );

}
