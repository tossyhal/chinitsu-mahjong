import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

const encode = (value) => Buffer.from(value).toString("base64url");
const hash = (value) => createHash("sha256").update(value).digest();

// ローカル試験のブラウザ役。鍵は試験ごとにメモリ上で作り、Workerには公開鍵だけを渡す。
export function device(userHandle) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(x, "base64url")],
      [-3, Buffer.from(y, "base64url")],
    ]),
  );
  const id = randomBytes(32);
  const credential = {
    id: encode(id),
    rawId: encode(id),
    type: "public-key",
    clientExtensionResults: {},
  };
  const clientData = (type, challenge, origin) =>
    Buffer.from(JSON.stringify({ type, challenge, origin }));
  return {
    create(challenge) {
      const data = clientData("webauthn.create", challenge, "http://localhost:8787");
      const authData = Buffer.concat([
        hash("localhost"),
        Buffer.of(0x45),
        Buffer.alloc(4 + 16),
        Buffer.of(0, id.length),
        id,
        cose,
      ]);
      const attestation = isoCBOR.encode(
        new Map([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      );
      return {
        ...credential,
        response: { clientDataJSON: encode(data), attestationObject: encode(attestation) },
      };
    },
    get(challenge, { origin = "http://localhost:8787", rp = "localhost", verified = true } = {}) {
      const data = clientData("webauthn.get", challenge, origin);
      const auth = Buffer.concat([hash(rp), Buffer.of(verified ? 5 : 1), Buffer.alloc(4)]);
      const signature = sign("sha256", Buffer.concat([auth, hash(data)]), privateKey);
      return {
        ...credential,
        response: {
          clientDataJSON: encode(data),
          authenticatorData: encode(auth),
          signature: encode(signature),
          userHandle,
        },
      };
    },
  };
}
