import type { Metadata } from "next";
import ExplorerClient from "../explorer/client";
import { readExplorerBootstrap } from "../../worker/bootstrap-context";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Service Nodes | Judecoin Explorer" };

export default function ServiceNodesPage() {
  return <ExplorerClient serviceNodesOnly initialData={readExplorerBootstrap()} />;
}
