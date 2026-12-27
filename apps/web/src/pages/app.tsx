import { QueryClientProvider } from "@tanstack/react-query";
import { App } from "../App";
import { AuthProvider } from "../auth";
import { mount } from "../mount";
import { queryClient } from "../query-client";

mount(
  <AuthProvider>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </AuthProvider>,
);
