// Plain JSON-RPC over fetch against a USER-SUPPLIED endpoint. No default endpoint, no API keys, no telemetry.

let nextId = 1;

export async function rpc(url, method, params = []) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(`RPC ${method}: ${body.error.message ?? 'error'}`);
  return body.result;
}

export const ethCall = (url, to, data, block = 'latest') => rpc(url, 'eth_call', [{ to, data }, block]);
export const getCode = (url, addr) => rpc(url, 'eth_getCode', [addr, 'latest']);
export const getBlockTimestamp = async (url) => Number(BigInt((await rpc(url, 'eth_getBlockByNumber', ['latest', false])).timestamp));
export const chainId = async (url) => Number(BigInt(await rpc(url, 'eth_chainId')));
