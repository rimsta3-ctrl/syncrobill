import { BrowserProvider, Contract } from "ethers";
import { CONTRACT_ADDRESS, RESOLVED_CONTRACT_ABI } from "../constants";

// Sepolia unless VITE_CHAIN_ID says otherwise (31337 = local Hardhat node)
export const EXPECTED_CHAIN_ID = BigInt(import.meta.env.VITE_CHAIN_ID || 11155111);
export const EXPECTED_CHAIN_ID_HEX = `0x${EXPECTED_CHAIN_ID.toString(16)}`;
export const IS_SEPOLIA = EXPECTED_CHAIN_ID === 11155111n;
export const EXPECTED_NETWORK_NAME = IS_SEPOLIA ? "Sepolia" : "Hardhat Local";

const NETWORK_CONFIG = {
  chainId: EXPECTED_CHAIN_ID_HEX,
  chainName: EXPECTED_NETWORK_NAME,
  nativeCurrency: IS_SEPOLIA
    ? { name: "Sepolia Ether", symbol: "SEP", decimals: 18 }
    : { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: import.meta.env.VITE_RPC_URL ? [import.meta.env.VITE_RPC_URL] : [],
  ...(IS_SEPOLIA ? { blockExplorerUrls: ["https://sepolia.etherscan.io"] } : {}),
};

export function getProvider() {
  if (!window.ethereum) return null;
  return new BrowserProvider(window.ethereum);
}

export function getContract(providerOrSigner) {
  if (!Array.isArray(RESOLVED_CONTRACT_ABI) || RESOLVED_CONTRACT_ABI.length === 0) {
    throw new Error("Syncrobill ABI is missing or malformed.");
  }

  if (!CONTRACT_ADDRESS) {
    throw new Error("VITE_CONTRACT_ADDRESS is not set.");
  }

  return new Contract(CONTRACT_ADDRESS, RESOLVED_CONTRACT_ABI, providerOrSigner);
}

export async function getChainId(provider) {
  const network = await provider.getNetwork();
  return network.chainId;
}

export async function ensureExpectedNetwork() {
  if (!window.ethereum) return false;

  try {
    await window.ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: EXPECTED_CHAIN_ID_HEX }],
    });
    return true;
  } catch (error) {
    if (error?.code === 4902) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [NETWORK_CONFIG],
      });
      return true;
    }

    throw error;
  }
}
