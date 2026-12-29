export function passkeysAvailable() {
  return (
    typeof location !== "undefined" &&
    location.origin === "http://localhost:8787" &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.prototype.toJSON === "function" &&
    typeof navigator.credentials?.create === "function" &&
    typeof navigator.credentials.get === "function"
  );
}

export async function usePasskey(
  type: "register" | "login",
  options: Record<string, unknown>,
  signal: AbortSignal,
) {
  if (typeof options.challenge !== "string") throw new Error();
  const credential =
    type === "register"
      ? await navigator.credentials.create({
          publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(
            options as unknown as PublicKeyCredentialCreationOptionsJSON,
          ),
          signal,
        })
      : await navigator.credentials.get({
          publicKey: PublicKeyCredential.parseRequestOptionsFromJSON({
            ...options,
            challenge: options.challenge,
          }),
          signal,
        });
  signal.throwIfAborted();
  if (!(credential instanceof PublicKeyCredential)) throw new Error();
  return { challenge: options.challenge, response: credential.toJSON() };
}
