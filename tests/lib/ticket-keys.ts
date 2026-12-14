import { exportJWK, generateKeyPair } from "jose";
import { qrAlgorithm } from "../../src/domain/ticket-qr.ts";

export async function qrKeyPair() {
  const { privateKey, publicKey } = await generateKeyPair(qrAlgorithm, { extractable: true });
  const kid = crypto.randomUUID();
  return { private: { ...(await exportJWK(privateKey)), kid }, public: { ...(await exportJWK(publicKey)), kid } };
}
