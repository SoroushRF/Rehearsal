import { QueryClientProvider } from "@tanstack/react-query";
import { ReplayPage } from "../components/ReplayPage";
import { mount } from "../mount";
import { queryClient } from "../query-client";
import { replayParam } from "../replay";

mount(
  <QueryClientProvider client={queryClient}>
    <ReplayPage id={replayParam(window.location.search) ?? ""} />
  </QueryClientProvider>,
);
