require("dotenv").config({ path: ".env.deploy" });
require("@nomicfoundation/hardhat-toolbox");

const deployPrivateKey = process.env.DEPLOY_PRIVATE_KEY;
const deployRpcUrl     = process.env.DEPLOY_RPC_URL;

if (!deployPrivateKey || !deployRpcUrl) {
  console.warn(
    "[hardhat] DEPLOY_PRIVATE_KEY ou DEPLOY_RPC_URL manquant dans .env.deploy. " +
    "Le réseau Sepolia sera désactivé."
  );
}

module.exports = {
  solidity: "0.8.24",
  networks: {
    localhost: {
      url: process.env.LOCAL_RPC_URL || "http://127.0.0.1:8545",
    },
    sepolia: {
      url:      deployRpcUrl     || "",
      accounts: deployPrivateKey ? [deployPrivateKey] : [],
    },
  },
};