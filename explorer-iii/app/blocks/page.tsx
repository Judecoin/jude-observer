import type { Metadata } from "next";
import ExplorerClient from "../explorer/client";
import { readExplorerBootstrap } from "../../worker/bootstrap-context";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Blocks | Judecoin Explorer" };

export default function BlocksPage() {
  return <ExplorerClient blocksOnly initialData={readExplorerBootstrap()} />;
}
