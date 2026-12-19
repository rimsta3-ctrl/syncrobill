// Deploys Syncrobil to the local Hardhat node and prints its address.
//   npx hardhat run scripts/deploy-local.js --network localhost
//
// The first deployment on a fresh node always gets the same address, which is the
// one docker-compose.yml gives to the backend and the frontend. Running the script
// again on the same node reuses that contract instead of deploying a second one.
import hre from "hardhat";

const { ethers } = hre;

function resolveServerSigner() {
  const { DEPLOY_SERVER_SIGNER, SYNCROBILL_SIGNER_PRIVATE_KEY } = process.env;

  if (DEPLOY_SERVER_SIGNER) return ethers.getAddress(DEPLOY_SERVER_SIGNER);

  try {
    return new ethers.Wallet(SYNCROBILL_SIGNER_PRIVATE_KEY.trim()).address;
  } catch {
    // Never print the original error: it could contain the key
    throw new Error(
      "Set SYNCROBILL_SIGNER_PRIVATE_KEY (backend/.env) to a valid private key, " +
      "or DEPLOY_SERVER_SIGNER to the signer's public address."
    );
  }
}

async function main() {
  const { chainId } = await ethers.provider.getNetwork();
  if (chainId !== 31337n) {
    throw new Error(`deploy-local.js is for the local chain only (got chain ${chainId}). Use deploy.js.`);
  }

  const serverSigner = resolveServerSigner();
  const [deployer] = await ethers.getSigners();
  const firstAddress = ethers.getCreateAddress({ from: deployer.address, nonce: 0 });

  let contract;
  if ((await ethers.provider.getCode(firstAddress)) !== "0x") {
    contract = await ethers.getContractAt("Syncrobil", firstAddress);
    console.log("Contract already deployed on this node, reusing it.");
    if ((await contract.serverSigner()) !== serverSigner) {
      await (await contract.setServerSigner(serverSigner)).wait();
      console.log("Server signer updated.");
    }
  } else if ((await deployer.getNonce()) !== 0) {
    // Any other address would not match the one in docker-compose.yml
    throw new Error(
      `The deployer account was used before the contract was deployed, so it cannot get the address ${firstAddress}. ` +
      "Restart the chain, then deploy again: docker compose restart chain && docker compose up"
    );
  } else {
    contract = await ethers.deployContract("Syncrobil", [serverSigner]);
    await contract.waitForDeployment();
  }

  console.log(`Server signer    : ${serverSigner}`);
  console.log(`CONTRACT_ADDRESS : ${await contract.getAddress()}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
