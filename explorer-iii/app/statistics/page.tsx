import type { Metadata } from "next";
import ExplorerClient from "../explorer/client";
import { readExplorerBootstrap } from "../../worker/bootstrap-context";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Network Statistics | Judecoin Explorer" };

export default function StatisticsPage() {
  return <ExplorerClient statisticsOnly initialData={readExplorerBootstrap()} />;
}
