import hre from "hardhat";
import { expect } from "chai";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";

const { ethers } = hre;

const ONE_ETH = ethers.parseEther("1");
const DOC_HASH = `0x${"ab".repeat(32)}`;
const DAY = 24 * 60 * 60;
const State = { Created: 0n, Locked: 1n, Released: 2n, Inactive: 3n };

// Same message as sign_document() in backend/main.py
const signBL = (signer, id, docHash, value) =>
  signer.signMessage(
    ethers.getBytes(
      ethers.solidityPackedKeccak256(["uint256", "bytes32", "uint256"], [id, docHash, value])
    )
  );

describe("Syncrobil", () => {
  async function deployFixture() {
    const [owner, buyer, seller, stranger] = await ethers.getSigners();
    // The throwaway key used by the backend tests
    const server = new ethers.Wallet(`0x${"11".repeat(32)}`);
    const contract = await ethers.deployContract("Syncrobil", [server.address]);
    return { contract, server, owner, buyer, seller, stranger };
  }

  async function lockedFixture() {
    const base = await deployFixture();
    const deadline = (await time.latest()) + 30 * DAY;
    await base.contract.connect(base.buyer).createShipment(base.seller.address, deadline, { value: ONE_ETH });
    return { ...base, deadline };
  }

  async function validatedFixture() {
    const base = await lockedFixture();
    const signature = await signBL(base.server, 1, DOC_HASH, ONE_ETH);
    await base.contract.connect(base.seller).submitBL(1, DOC_HASH, signature);
    return { ...base, signature };
  }

  describe("deployment", () => {
    it("stores the owner and the server signer", async () => {
      const { contract, owner, server } = await loadFixture(deployFixture);
      expect(await contract.owner()).to.equal(owner.address);
      expect(await contract.serverSigner()).to.equal(server.address);
    });

    it("rejects a zero server signer", async () => {
      await expect(ethers.deployContract("Syncrobil", [ethers.ZeroAddress]))
        .to.be.revertedWith("Adresse signataire invalide");
    });
  });

  describe("createShipment", () => {
    it("locks the funds and records the shipment", async () => {
      const { contract, buyer, seller } = await loadFixture(deployFixture);
      const deadline = (await time.latest()) + DAY;
      const tx = contract.connect(buyer).createShipment(seller.address, deadline, { value: ONE_ETH });

      await expect(tx).to.emit(contract, "ShipmentCreated").withArgs(1, buyer.address, ONE_ETH);
      await expect(tx).to.changeEtherBalances([buyer, contract], [-ONE_ETH, ONE_ETH]);

      const s = await contract.shipments(1);
      expect(s.buyer).to.equal(buyer.address);
      expect(s.seller).to.equal(seller.address);
      expect(s.value).to.equal(ONE_ETH);
      expect(s.state).to.equal(State.Locked);
      expect(s.billOfLadingHash).to.equal(ethers.ZeroHash);
      expect(s.isValidatedByAI).to.equal(false);
      expect(s.deadline).to.equal(deadline);
      expect(await contract.shipmentCount()).to.equal(1);
    });

    it("rejects an empty deposit, a zero seller and a past deadline", async () => {
      const { contract, buyer, seller } = await loadFixture(deployFixture);
      const c = contract.connect(buyer);
      const now = await time.latest();
      await expect(c.createShipment(seller.address, now + DAY)).to.be.revertedWith("Depot minimum requis");
      await expect(c.createShipment(ethers.ZeroAddress, now + DAY, { value: 1 }))
        .to.be.revertedWith("Adresse vendeur invalide");
      await expect(c.createShipment(seller.address, now, { value: 1 }))
        .to.be.revertedWith("Date limite deja passee");
    });
  });

  describe("submitBL", () => {
    it("accepts a valid signature", async () => {
      const { contract, server, seller } = await loadFixture(lockedFixture);
      const signature = await signBL(server, 1, DOC_HASH, ONE_ETH);
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, signature))
        .to.emit(contract, "BLValidated").withArgs(1, DOC_HASH);

      const s = await contract.shipments(1);
      expect(s.isValidatedByAI).to.equal(true);
      expect(s.billOfLadingHash).to.equal(DOC_HASH);
    });

    it("accepts the signature produced by the Python backend", async () => {
      const { contract, seller } = await loadFixture(lockedFixture);
      // From test_signature_vector_shared_with_the_contract_tests
      const signature =
        "0xc16d9a5879ded948fc365970f116525062cfbd452c7018211636c6f300f5da3a29" +
        "676d134e908d79b21b5831025f4ee184363169d1cfa88cdef4c4075d4400321b";
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, signature)).to.emit(contract, "BLValidated");
    });

    it("rejects a wrong signer", async () => {
      const { contract, stranger, seller } = await loadFixture(lockedFixture);
      const signature = await signBL(stranger, 1, DOC_HASH, ONE_ETH);
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, signature))
        .to.be.revertedWith("Signature IA invalide ou non autorisee");
    });

    it("rejects a caller who is not the seller", async () => {
      const { contract, server, buyer, stranger } = await loadFixture(lockedFixture);
      const signature = await signBL(server, 1, DOC_HASH, ONE_ETH);
      for (const account of [buyer, stranger]) {
        await expect(contract.connect(account).submitBL(1, DOC_HASH, signature))
          .to.be.revertedWith("Seul le vendeur peut soumettre le B/L");
      }
    });

    it("rejects a signature issued for another shipment", async () => {
      const { contract, buyer, seller, signature, deadline } = await loadFixture(validatedFixture);
      await contract.connect(buyer).createShipment(seller.address, deadline, { value: ONE_ETH });
      await expect(contract.connect(seller).submitBL(2, DOC_HASH, signature))
        .to.be.revertedWith("Signature IA invalide ou non autorisee");
    });

    it("rejects a signature for another amount or another document", async () => {
      const { contract, server, seller } = await loadFixture(lockedFixture);
      const c = contract.connect(seller);
      await expect(c.submitBL(1, DOC_HASH, await signBL(server, 1, DOC_HASH, ONE_ETH - 1n)))
        .to.be.revertedWith("Signature IA invalide ou non autorisee");
      await expect(c.submitBL(1, ethers.id("other"), await signBL(server, 1, DOC_HASH, ONE_ETH)))
        .to.be.revertedWith("Signature IA invalide ou non autorisee");
    });

    it("rejects the old format, which signed the document hash only", async () => {
      const { contract, server, seller } = await loadFixture(lockedFixture);
      const signature = await server.signMessage(ethers.getBytes(DOC_HASH));
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, signature))
        .to.be.revertedWith("Signature IA invalide ou non autorisee");
    });

    it("rejects a malformed signature and an unknown shipment", async () => {
      const { contract, seller } = await loadFixture(lockedFixture);
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, "0x1234"))
        .to.be.revertedWith("Longueur de signature invalide");
      await expect(contract.connect(seller).submitBL(99, DOC_HASH, "0x1234"))
        .to.be.revertedWith("Expedition non active");
    });

    it("is accepted at the deadline and rejected one second later", async () => {
      const { contract, server, seller, deadline } = await loadFixture(lockedFixture);
      const signature = await signBL(server, 1, DOC_HASH, ONE_ETH);
      const snapshot = await hre.network.provider.send("evm_snapshot");

      await time.setNextBlockTimestamp(deadline + 1);
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, signature))
        .to.be.revertedWith("Date limite depassee");

      await hre.network.provider.send("evm_revert", [snapshot]);
      await time.setNextBlockTimestamp(deadline);
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, signature)).to.emit(contract, "BLValidated");
    });
  });

  describe("withdraw", () => {
    it("is refused before validation", async () => {
      const { contract, seller } = await loadFixture(lockedFixture);
      await expect(contract.connect(seller).withdraw(1)).to.be.revertedWith("Document non valide par l'IA");
    });

    it("pays the seller after validation", async () => {
      const { contract, seller } = await loadFixture(validatedFixture);
      const tx = contract.connect(seller).withdraw(1);
      await expect(tx).to.changeEtherBalances([contract, seller], [-ONE_ETH, ONE_ETH]);
      await expect(tx).to.emit(contract, "PaymentReleased").withArgs(1, seller.address, ONE_ETH);
      expect((await contract.shipments(1)).state).to.equal(State.Released);
    });

    it("still pays the seller after the deadline if the B/L was validated in time", async () => {
      const { contract, seller, deadline } = await loadFixture(validatedFixture);
      await time.increaseTo(deadline + DAY);
      await expect(contract.connect(seller).withdraw(1)).to.changeEtherBalance(seller, ONE_ETH);
    });

    it("cannot be done twice", async () => {
      const { contract, buyer, seller, deadline } = await loadFixture(validatedFixture);
      // A second deposit, so that the contract would have enough ETH to pay twice
      await contract.connect(buyer).createShipment(seller.address, deadline, { value: ONE_ETH });
      await contract.connect(seller).withdraw(1);
      await expect(contract.connect(seller).withdraw(1)).to.be.revertedWith("Fonds deja liberes ou inactifs");
    });

    it("is refused to anyone but the seller", async () => {
      const { contract, buyer } = await loadFixture(validatedFixture);
      await expect(contract.connect(buyer).withdraw(1)).to.be.revertedWith("Seul le vendeur peut retirer");
    });
  });

  describe("refund", () => {
    it("is refused until the deadline has passed", async () => {
      const { contract, buyer, deadline } = await loadFixture(lockedFixture);
      await time.setNextBlockTimestamp(deadline);
      await expect(contract.connect(buyer).refund(1)).to.be.revertedWith("Date limite non atteinte");
    });

    it("returns the funds to the buyer after the deadline", async () => {
      const { contract, buyer, deadline } = await loadFixture(lockedFixture);
      await time.increaseTo(deadline + 1);
      const tx = contract.connect(buyer).refund(1);
      await expect(tx).to.changeEtherBalances([contract, buyer], [-ONE_ETH, ONE_ETH]);
      await expect(tx).to.emit(contract, "Refunded").withArgs(1, buyer.address, ONE_ETH);
      expect((await contract.shipments(1)).state).to.equal(State.Inactive);
    });

    it("is refused to anyone but the buyer", async () => {
      const { contract, seller, stranger, deadline } = await loadFixture(lockedFixture);
      await time.increaseTo(deadline + 1);
      for (const account of [seller, stranger]) {
        await expect(contract.connect(account).refund(1))
          .to.be.revertedWith("Seul l'acheteur peut etre rembourse");
      }
    });

    it("is refused once a B/L was validated, even after the deadline", async () => {
      const { contract, buyer, deadline } = await loadFixture(validatedFixture);
      await time.increaseTo(deadline + 1);
      await expect(contract.connect(buyer).refund(1)).to.be.revertedWith("Document deja valide par l'IA");
    });

    it("cannot be done twice and closes the shipment", async () => {
      const { contract, server, buyer, seller, deadline } = await loadFixture(lockedFixture);
      await contract.connect(buyer).createShipment(seller.address, deadline, { value: ONE_ETH });
      await time.increaseTo(deadline + 1);
      await contract.connect(buyer).refund(1);
      await expect(contract.connect(buyer).refund(1)).to.be.revertedWith("Fonds deja liberes ou inactifs");
      await expect(
        contract.connect(seller).submitBL(1, DOC_HASH, await signBL(server, 1, DOC_HASH, ONE_ETH))
      ).to.be.revertedWith("Expedition non active");
    });
  });

  describe("setServerSigner", () => {
    it("lets the owner rotate the key, with immediate effect", async () => {
      const { contract, owner, server, seller, stranger } = await loadFixture(lockedFixture);
      await expect(contract.connect(owner).setServerSigner(stranger.address))
        .to.emit(contract, "ServerSignerUpdated").withArgs(server.address, stranger.address);

      await expect(contract.connect(seller).submitBL(1, DOC_HASH, await signBL(server, 1, DOC_HASH, ONE_ETH)))
        .to.be.revertedWith("Signature IA invalide ou non autorisee");
      await expect(contract.connect(seller).submitBL(1, DOC_HASH, await signBL(stranger, 1, DOC_HASH, ONE_ETH)))
        .to.emit(contract, "BLValidated");
    });

    it("is refused to a non-owner and for the zero address", async () => {
      const { contract, owner, stranger } = await loadFixture(deployFixture);
      await expect(contract.connect(stranger).setServerSigner(stranger.address))
        .to.be.revertedWith("Seul le proprietaire peut executer ceci");
      await expect(contract.connect(owner).setServerSigner(ethers.ZeroAddress))
        .to.be.revertedWith("Adresse invalide");
    });
  });
});
