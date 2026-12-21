// Session token lives strictly in JS memory (never localStorage or sessionStorage).
let inMemoryToken: string | null = null;
const authRequiredListeners = new Set<() => void>();

export function getAccessToken(): string | null {
  return inMemoryToken;
}

export function setAccessToken(token: string | null): void {
  inMemoryToken = token && token.trim() ? token.trim() : null;
}

export function clearAccessToken(): void {
  inMemoryToken = null;
}

export function onAuthRequired(listener: () => void): () => void {
  authRequiredListeners.add(listener);
  return () => {
    authRequiredListeners.delete(listener);
  };
}

export function notifyAuthRequired(): void {
  inMemoryToken = null;
  for (const listener of authRequiredListeners) {
    listener();
  }
}

export async function authFetch(
  input: RequestInfo | URL,
  init: RequestInit = {}
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (inMemoryToken && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${inMemoryToken}`);
  }
  const response = await fetch(input, { ...init, headers });
  if (response.status === 401) {
    notifyAuthRequired();
  }
  return response;
}
