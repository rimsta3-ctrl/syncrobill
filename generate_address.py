import os
import sys
from eth_account import Account
from dotenv import load_dotenv

# Charge les variables de backend/.env
load_dotenv(os.path.join(os.path.dirname(os.path.abspath(__file__)), "backend", ".env"))

def main():
    # Récupère la clé depuis backend/.env
    private_key = os.getenv("SYNCROBILL_SIGNER_PRIVATE_KEY")
    
    if not private_key:
        print("ERREUR : La variable SYNCROBILL_SIGNER_PRIVATE_KEY est introuvable dans backend/.env")
        return 1

    try:
        # Nettoyage et génération
        account = Account.from_key(private_key.strip())
        print(f"\n[SUCCESS] Clé chargée depuis backend/.env")
        print(f"ADRESSE PUBLIQUE : {account.address}")
        return 0
    except Exception as exc:
        print(f"ERREUR : Clé privée invalide dans backend/.env : {exc}")
        return 1

if __name__ == "__main__":
    sys.exit(main())