import { done, failed, pending, waitUntil } from "../../../tests/helpers/wait.ts";

// Observe the acknowledgement of the single real mutation started by act().
// A click, a filesystem effect, or an unrelated response is not its receipt.
export async function withNativeMutationReceipt(session, { method, url }, act) {
  const requests = new Set();
  let requestId, response, completion;
  function observe({ method: event, params }) {
    if (event === "Network.requestWillBeSent" && params.request.method === method && params.request.url === url) {
      requests.add(params.requestId);
      requestId ??= params.requestId;
    }
    if (requestId === undefined || params?.requestId !== requestId) return;
    if (event === "Network.responseReceived") response = params.response;
    if (event === "Network.loadingFinished") completion = { received: true };
    if (event === "Network.loadingFailed") completion = { received: false, error: params.errorText };
  }
  function probe() {
    const state = { requestId, status: response?.status, completion };
    if (requests.size > 1) return failed("Multiple mutation requests", state);
    if (!completion) return pending(state);
    if (!completion.received) return failed("Mutation transport failed", state);
    if (response?.url !== url || !(response.status >= 200 && response.status < 300)) {
      return failed("Mutation was not acknowledged", state);
    }
    return done({ requestId, status: response.status });
  }
  const stop = session.page.onEvent(observe);
  try {
    await act();
    return await waitUntil(probe, { label: `${method} ${url} completion` });
  } finally {
    stop();
  }
}
