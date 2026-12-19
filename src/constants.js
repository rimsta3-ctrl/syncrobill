import contractABI from "./abis/Syncrobil.json";

export const CONTRACT_ADDRESS =
  import.meta.env.VITE_CONTRACT_ADDRESS || "";

export const RESOLVED_CONTRACT_ABI = Array.isArray(contractABI?.abi)
  ? contractABI.abi
  : Array.isArray(contractABI)
    ? contractABI
    : [];
