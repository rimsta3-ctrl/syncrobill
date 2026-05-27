# SyncroBill

A trade finance dApp that simulates a Letter of Credit on Ethereum. An importer locks ETH in escrow on Sepolia testnet, an exporter uploads a Bill of Lading PDF that is validated by an AI backend and hashed on-chain, and funds are released once the document passes verification.

---

## How It Works

1. **Importer** connects MetaMask, enters the seller address and ETH amount, and clicks **Deposit Funds** — this calls `createShipment` on the smart contract and locks the ETH in escrow.
2. **Exporter** uploads a Bill of Lading PDF. The app sends it to the FastAPI AI backend, which extracts text, runs semantic validation via Gemini (with Groq as fallback), and returns a signed SHA-256 hash if the document is valid.
3. The signed hash is submitted on-chain via `submitBL`. The contract verifies the signature against the registered `serverSigner` address before accepting it.
4. **Exporter** clicks **Confirm Withdrawal** — the contract checks `isValidatedByAI` and transfers the escrowed funds to the seller.

---

## Stack

| Layer | Technology |
|---|---|
| Frontend | React 18, Vite, React Router, Ethers v6 |
| Smart Contract | Solidity 0.8.24, Hardhat, Sepolia testnet |
| Wallet | MetaMask |
| AI Backend | Python, FastAPI, Google Gemini, Groq, pdfplumber |
| Database | Supabase (optional) |
| UI | Framer Motion, Lucide React |
| Languages | English, French, German, Italian, Spanish, Arabic |

---

## Project Structure

```
contracts/
  syncrobill.sol          Escrow contract with AI signature verification

scripts/
  deploy.js               Hardhat deployment script (reads .env.deploy)

backend/
  main.py                 FastAPI entry point — PDF extraction, validation, signing
  validators.py           AI validation chain: Gemini → Groq → keyword fallback

src/
  constants/
    index.js              Contract address + ABI resolver
    abis/Syncrobil.json   Contract ABI
  hooks/
    useWallet.js          MetaMask connection, balance, network switching
    useShipment.js        On-chain shipment logic (deposit, submitBL, withdraw)
    useSupabase.js        Database reads and writes
  components/
    Terminal.jsx          Main dApp UI
    ActionPanel.jsx       Deposit / B/L upload / withdraw forms
    ContractInfo.jsx      Live shipment state display
    WalletStatus.jsx      Wallet connection status
    LandingPage.jsx       Landing route
    Navbar.jsx
  utils/
    blockchain.js         Provider, contract instance, network helpers
  i18n.jsx                Translations (en, fr, de, it, es, ar)

generate_address.py       Derives public address from a private key
```

---

## Prerequisites

- Node.js 18+ and npm
- Python 3.10+ and pip
- MetaMask browser extension
- Sepolia ETH — free from [sepoliafaucet.com](https://sepoliafaucet.com)
- A Gemini API key — free at [aistudio.google.com](https://aistudio.google.com)
- A Groq API key (optional fallback) — free at [console.groq.com](https://console.groq.com)
- Supabase project (optional — history won't persist without it, but all blockchain actions still work)

---

## Environment Variables

Three separate env files keep secrets in the right scope.

### `.env` — frontend (Vite injects these into the browser bundle)

```env
VITE_CONTRACT_ADDRESS=0x...deployed_contract_address...
VITE_BL_API_URL=http://localhost:8000/validate-bl
VITE_RPC_URL=https://sepolia.infura.io/v3/your_project_id
VITE_SUPABASE_URL=your_supabase_project_url         # optional
VITE_SUPABASE_ANON_KEY=your_supabase_anon_key       # optional
```

> Never put private keys here — everything in `.env` is visible in the browser bundle.

### `backend/.env` — AI backend only

```env
SYNCROBILL_SIGNER_PRIVATE_KEY=0x...server_signing_key...
GEMINI_API_KEY=AIza...
GROQ_API_KEY=gsk_...                                # optional
GROQ_MODEL=llama-3.3-70b-versatile                  # optional, this is the default
MIN_CONFIDENCE=0.75                                 # optional, default 0.75
```

To get the `SYNCROBILL_SIGNER_PRIVATE_KEY` value and its corresponding public address, run:

```bash
python generate_address.py
```

Copy the printed public address into `DEPLOY_SERVER_SIGNER` below.

### `.env.deploy` — Hardhat deployment scripts only (never read by Vite)

```env
DEPLOY_PRIVATE_KEY=0x...deployer_wallet_private_key...
DEPLOY_RPC_URL=https://sepolia.infura.io/v3/your_project_id
DEPLOY_SERVER_SIGNER=0x...public_address_from_generate_address_py...
```

All three files are git-ignored and must never be committed.

---

## Installation

```bash
# Node dependencies
npm install --legacy-peer-deps

# Python dependencies
pip install -r requirements.txt
```

---

## Running Locally

**Terminal 1 — AI backend:**
```bash
cd backend
uvicorn main:app --reload
```

The service runs at `http://localhost:8000`. Visit `/health` to confirm Gemini and Groq are active.

**Terminal 2 — Frontend:**
```bash
npm run dev
```

Open `http://localhost:5173`. Routes:
- `/` — landing page
- `/terminal` — wallet connection, shipment actions, transaction history

---

## Deploying the Smart Contract

The contract constructor takes the server signer address as a parameter, so the AI validation key is set at deploy time and can be rotated later without redeployment.

```bash
npx hardhat run scripts/deploy.js --network sepolia
```

After deployment:
1. Copy the printed contract address
2. Set `VITE_CONTRACT_ADDRESS` in `.env`
3. Restart `npm run dev`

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

The backend runs a chain of fallbacks to ensure validation always returns a result:

```
Gemini 2.5 Flash → Groq (llama-3.3-70b) → Keyword matching
```

For each uploaded PDF, the backend:
1. Extracts text using `pdfplumber` (falls back to Tesseract OCR for scanned PDFs)
2. Sends document text to the active AI model with a structured prompt
3. Validates that the document contains: Bill of Lading identifier, Shipper, Consignee, goods description, and an amount matching the escrowed value
4. Checks for fraud indicators: inconsistent dates, mismatched ports, suspicious patterns
5. Rejects documents below the configured confidence threshold (`MIN_CONFIDENCE`)
6. Signs the SHA-256 hash of the PDF bytes with the server private key

The same PDF uploaded twice hits the in-memory cache and skips the AI call entirely.

**Test the backend directly:**
```bash
curl -X POST http://localhost:8000/validate-bl \
  -F "file=@your_document.pdf" \
  -F "expected_amount=0.5"
```

A valid document returns:
```json
{
  "valid": true,
  "hash": "a3f9...",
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
1. Create a second account in MetaMask (**Account icon → Add account**)
2. Use Account 1 as the importer (deposit)
3. Switch to Account 2 as the exporter (submit B/L, withdraw)

The seller address entered in the importer form must match the MetaMask account used for the exporter steps.

---

## Useful Commands

```bash
npm run dev                                          # Start frontend
npm run build                                        # Production build
uvicorn backend.main:app --reload                    # Start AI backend
npx hardhat run scripts/deploy.js --network sepolia  # Deploy contract
python generate_address.py                           # Verify signing key
```

---

## Known Limitations

- No contract test suite — the `test/` folder contains Hardhat boilerplate only
- MetaMask only — WalletConnect and other providers are not supported
- Validation history resets on backend restart (in-memory cache, no persistence)
- The terminal displays one shipment at a time; switching requires manual ID input
