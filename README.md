# SyncroBill

A trade finance dApp that simulates a Letter of Credit on Ethereum. An importer locks ETH in escrow, an exporter uploads a Bill of Lading PDF that is validated by an AI backend and hashed on-chain, and funds are released once the document passes verification. If no valid document arrives before the deadline, the importer gets a refund.

The frontend, the backend and a local blockchain run in Docker; the backend also exposes the contract state through a REST API.

---

## How It Works

1. **Importer** connects MetaMask, enters the seller address, the ETH amount and a deadline, and clicks **Deposit Funds**. This calls `createShipment` and locks the ETH in escrow.
2. **Exporter** uploads a Bill of Lading PDF. The FastAPI backend reads the shipment from the contract, extracts the text, validates it with Gemini (Groq as fallback), and returns the SHA-256 of the file with a signature.
3. The hash and the signature are submitted on-chain via `submitBL`. The contract checks that the signature comes from `serverSigner` and covers this shipment id, this hash and this amount: `keccak256(abi.encodePacked(shipmentId, docHash, valueInWei))`.
4. **Exporter** clicks **Confirm Withdrawal**. The contract checks `isValidatedByAI` and transfers the funds to the seller.
5. If no B/L was validated before the deadline, the **importer** can click **Refund deposit**, which calls `refund`.

---

## Architecture

```
                         Browser (React + Ethers)
                          |                    |
        REST: validation, |                    | transactions signed in MetaMask:
        contract reads    |                    | createShipment, submitBL,
                          v                    v withdraw, refund
   Gemini / Groq <--- FastAPI backend ---> Ethereum node ---> Syncrobil contract
                      signs valid B/Ls     (Hardhat or Sepolia)

   Supabase (optional): history and PDF storage, called from the browser
```

Docker Compose services:

| Service | Content | Port |
|---|---|---|
| `frontend` | Vite build served by nginx | 5173 |
| `backend` | FastAPI: validation, signature, REST API | 8000 |
| `chain` | Local Hardhat node | 8545 (localhost only) |
| `deploy` | Deploys the contract to `chain`, prints its address, then exits | - |

---

## Stack

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, React Router, Ethers v6 |
| Smart Contract | Solidity 0.8.24, Hardhat, Sepolia testnet |
| Wallet | MetaMask |
| AI Backend | Python, FastAPI, Google Gemini, Groq, pdfplumber |
| Database | Supabase (optional) |
| Containers | Docker, Docker Compose, nginx |
| Tests | Hardhat + Chai, pytest, GitHub Actions |
| UI | Framer Motion, Lucide React |
| Languages | English, French, German, Italian, Spanish, Arabic |

---

## Project Structure

```
contracts/syncrobill.sol    Escrow contract: signature verification, deadline, refund
scripts/
  deploy.js                 Sepolia deployment (reads .env.deploy)
  deploy-local.js           Local deployment (used by docker compose)
test/Syncrobil.js           Contract tests

backend/
  main.py                   FastAPI app: PDF extraction, validation, signature
  chain.py                  REST endpoints that read the contract (web3.py)
  validators.py             AI validation chain: Gemini, Groq, keyword fallback
  tests/                    pytest suite with a mocked web3 provider
  Dockerfile

src/
  constants.js              Contract address and ABI
  abis/Syncrobil.json       Contract ABI, also used by the backend
  hooks/
    useWallet.js            MetaMask connection, balance, network switching
    useShipment.js          Deposit, submitBL, withdraw, refund
    useSupabase.js          Database reads and writes
  components/               Terminal, ActionPanel, ContractInfo, WalletStatus...
  utils/
    api.js                  REST client for the backend
    blockchain.js           Wallet provider, contract instance, network helpers
  i18n.jsx                  Translations (en, fr, de, it, es, ar)

Dockerfile, nginx.conf      Frontend image
Dockerfile.hardhat          Local chain image
docker-compose.yml          Full local stack
generate_address.py         Prints the public address of the backend signing key
```

---

## Prerequisites

For Docker: Docker with Compose v2, MetaMask, and a Gemini or Groq API key. Without Docker, or to use Sepolia:

- Node.js 18+ and npm
- Python 3.10+ and pip
- MetaMask browser extension
- Sepolia ETH — free from [sepoliafaucet.com](https://sepoliafaucet.com)
- A Gemini API key: free at [aistudio.google.com](https://aistudio.google.com)
- A Groq API key (optional fallback): free at [console.groq.com](https://console.groq.com)
- Supabase project (optional — history won't persist without it, but all blockchain actions still work)

---

## Quick Start with Docker

1. Create the backend configuration:

   ```bash
   cp backend/.env.example backend/.env
   ```

2. Generate a signing key and paste it as `SYNCROBILL_SIGNER_PRIVATE_KEY` in `backend/.env`. Use it for nothing else.

   ```bash
   docker compose run --rm --build --no-deps backend python -W ignore -c "from eth_account import Account; print('0x' + bytes(Account.create().key).hex())"
   ```

3. Set `GEMINI_API_KEY` or `GROQ_API_KEY` in the same file. Without either, only the keyword fallback runs, and its confidence (0.6) is below the default threshold (0.75), so every document is rejected.

4. Start everything:

   ```bash
   docker compose up --build
   ```

5. Open `http://localhost:5173`. API documentation: `http://localhost:8000/docs`.

The contract address is printed by the one-shot service:

```bash
docker compose logs deploy
```

**MetaMask on the local chain:** the app asks MetaMask to add the network "Hardhat Local" (RPC `http://localhost:8545`, chain ID 31337). Import two of the test accounts listed by `docker compose logs chain`, one as importer and one as exporter. Their keys are public: never send real funds to them.

The local chain lives in memory. After `docker compose down`, or a restart of `chain`, run `docker compose up` again to redeploy the contract. If MetaMask then reports a nonce error, clear the account's activity data in its advanced settings.

### Building the images separately

```bash
docker build -f backend/Dockerfile -t syncrobill-backend .
docker build -t syncrobill-frontend \
  --build-arg VITE_CONTRACT_ADDRESS=0xYourContractAddress \
  --build-arg VITE_API_URL=http://localhost:8000 \
  --build-arg VITE_RPC_URL=https://sepolia.infura.io/v3/your_project_id .
```

`VITE_*` values are written into the JavaScript during the build, so they are build arguments, not runtime variables: changing one means rebuilding the image. Available arguments: `VITE_CONTRACT_ADDRESS`, `VITE_API_URL`, `VITE_BL_API_URL`, `VITE_CHAIN_ID`, `VITE_RPC_URL`, `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`.

---

## Environment Variables

Three separate files keep secrets in the right scope. Each has a template to copy. The copies are git-ignored and must never be committed.

| File | Template | Used by |
|---|---|---|
| `backend/.env` | `backend/.env.example` | Backend, and the local `deploy` service |
| `.env` | `.env.example` | Vite. Everything in it is visible in the browser: no private keys |
| `.env.deploy` | `.env.deploy.example` | Hardhat, for Sepolia deployments |

With Docker Compose only `backend/.env` is needed. Compose sets the addresses of the local stack itself, and reads only the two optional Supabase values from `.env`.

`backend/.env`:

| Variable | Meaning |
|---|---|
| `SYNCROBILL_SIGNER_PRIVATE_KEY` | Signs validated documents |
| `GEMINI_API_KEY`, `GROQ_API_KEY` | AI providers, at least one needed in practice |
| `GROQ_MODEL` | Default `llama-3.3-70b-versatile` |
| `MIN_CONFIDENCE` | Default `0.75` |
| `RPC_URL`, `CONTRACT_ADDRESS` | Contract read by the API. Must match the frontend's |

`.env`:

| Variable | Meaning |
|---|---|
| `VITE_CONTRACT_ADDRESS` | Required, no default |
| `VITE_API_URL` | Backend URL, default `http://localhost:8000` |
| `VITE_BL_API_URL` | Optional, default `VITE_API_URL` + `/validate-bl` |
| `VITE_CHAIN_ID` | Default `11155111` (Sepolia); `31337` for a local Hardhat node |
| `VITE_RPC_URL` | RPC URL given to MetaMask when it adds the network |
| `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` | Optional |

---

## Running without Docker

```bash
npm install --legacy-peer-deps
pip install -r requirements.txt
```

OCR of scanned PDFs also needs the `tesseract` program on the machine.

**Terminal 1, backend:**
```bash
cd backend
uvicorn main:app --reload
```

On Windows, `start-backend.bat` creates a virtual environment, installs the dependencies and starts the backend.

**Terminal 2, frontend:**
```bash
npm run dev
```

Open `http://localhost:5173`. Routes: `/` (landing page) and `/terminal` (wallet, shipment actions, history).

---

## REST API

Interactive documentation is at `/docs`, the OpenAPI schema at `/openapi.json`.

| Method | Path | Result |
|---|---|---|
| GET | `/shipments` | All shipments, with `count` |
| GET | `/shipments/{id}` | `buyer`, `seller`, `value` (ETH), `state`, `billOfLadingHash`, `isValidatedByAI`, `deadline` |
| GET | `/escrow/balance` | ETH held by the contract |
| GET | `/signer` | Current `serverSigner` of the contract |
| POST | `/validate-bl` | Validates a PDF for a shipment and signs it (form fields `file`, `shipment_id`) |
| GET | `/validations` | Documents validated since the backend started |
| GET | `/health` | Status and active AI providers |

Errors: `404` unknown shipment, `409` shipment no longer waiting for a B/L, `503` node or contract unreachable. The API never sends transactions: `createShipment`, `submitBL`, `withdraw` and `refund` are signed by the user in MetaMask.

```bash
curl http://localhost:8000/shipments/1
```

```json
{
  "id": 1,
  "buyer": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
  "seller": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "value": "0.5",
  "state": "Locked",
  "billOfLadingHash": "0x0000000000000000000000000000000000000000000000000000000000000000",
  "isValidatedByAI": false,
  "deadline": 1800292110
}
```

---

## Tests

```bash
npx hardhat test                      # contract

pip install -r requirements-dev.txt
pytest                                # backend, no node or API key needed
```

GitHub Actions (`.github/workflows/ci.yml`) runs both suites and builds the backend and frontend images on every push and pull request.

---

## Deploying the Smart Contract to Sepolia

Fill in `.env.deploy`. `DEPLOY_SERVER_SIGNER` is the public address of the backend signing key; this prints it:

```bash
python generate_address.py
```

The contract constructor takes the server signer address as a parameter, so the AI validation key is set at deploy time and can be rotated later without redeployment.

```bash
npx hardhat run scripts/deploy.js --network sepolia
```

After deployment:
1. Copy the printed contract address
2. Set `VITE_CONTRACT_ADDRESS` in `.env` and `CONTRACT_ADDRESS` in `backend/.env`
3. Restart the backend and `npm run dev`

Contracts deployed before the deadline and refund were added are not compatible with this version: deploy a new one.

To rotate the signing key later (no redeployment needed):
```bash
npx hardhat console --network sepolia
```
```js
const contract = await ethers.getContractAt("Syncrobil", "YOUR_CONTRACT_ADDRESS");
await contract.setServerSigner("0x...new_signer_address...");
```

---

## AI Validation Backend

The backend tries each validator in turn until one answers:

```
Gemini 2.5 Flash → Groq (llama-3.3-70b) → Keyword matching
```

For each uploaded PDF, the backend:
1. Extracts text using `pdfplumber` (falls back to Tesseract OCR for scanned PDFs)
2. Sends document text to the active AI model with a structured prompt
3. Validates that the document contains: Bill of Lading identifier, Shipper, Consignee, goods description, and an amount matching the escrowed value
4. Checks for fraud indicators: inconsistent dates, mismatched ports, suspicious patterns
5. Rejects documents below the configured confidence threshold (`MIN_CONFIDENCE`)
6. Signs the shipment id, the SHA-256 of the PDF and the escrowed amount with the server private key

The same PDF uploaded twice for the same amount hits the in-memory cache and skips the AI call.

**Test the backend directly** (shipment 1 must exist and be waiting for a B/L):
```bash
curl -X POST http://localhost:8000/validate-bl \
  -F "file=@your_document.pdf" \
  -F "shipment_id=1"
```

A valid document returns:
```json
{
  "valid": true,
  "hash": "0xa3f9...",
  "signature": "0x1c3b...",
  "confidence": 0.95,
  "validated_by": "gemini",
  "extracted": {
    "shipper": "ACME Exports Ltd",
    "consignee": "EuroTech Imports",
    "goods": "Electronic components",
    "amount": "0.5",
    "fraud_flags": []
  }
}
```

---

## Supabase Setup

When configured, the app expects:

- A `shipments` table with columns: `blockchain_id`, `buyer`, `seller`, `amount`, `bl_hash`, `document_url`, `status`
- A Storage bucket named `documents` with public read access

If Supabase credentials are absent, the client is set to `null` and all database calls are silently skipped. All on-chain actions work normally without it.

---

## Important: Two Wallets Required for Testing

The smart contract enforces role separation — the buyer who creates a shipment and the seller who submits the B/L and withdraws funds must be different addresses.

To test the full flow with one browser:
1. Create a second account in MetaMask (**Account icon → Add account**), or import a second Hardhat test account
2. Use Account 1 as the importer (deposit)
3. Switch to Account 2 as the exporter (submit B/L, withdraw)

The seller address entered in the importer form must match the MetaMask account used for the exporter steps.

---

## Limitations

- **Single trusted signer.** One backend key decides which documents are valid. Whoever holds it can approve any B/L, and the contract owner can replace it at any time.
- **AI validation is not proof of authenticity.** The model checks that the text looks like a consistent Bill of Lading. It cannot tell whether the carrier really issued it, and a well-made forgery can pass.
- **In-memory cache.** Validation results and history are lost when the backend restarts and are not shared between instances.
- The signature does not include the contract address or the chain ID. Use a different signing key for each deployment.
- `GET /shipments` reads every shipment from the node, without pagination.
- The API has no authentication, and accepts requests from any origin.
- MetaMask only. The terminal shows one shipment at a time.
