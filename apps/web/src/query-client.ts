import { QueryClient } from "@tanstack/react-query";
import { RefusedError } from "./api";

// A refusal is the server's answer, not a glitch: show it at once instead of retrying.
export const queryClient = new QueryClient({
  defaultOptions: {
    queries: { retry: (count, err) => !(err instanceof RefusedError) && count < 2 },
  },
});
