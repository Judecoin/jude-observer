import type { Metadata } from "next";
import ExplorerClient from "../explorer/client";
import { readExplorerBootstrap } from "../../worker/bootstrap-context";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Transactions | Judecoin Explorer" };

export default function TransactionsPage() {
  return <ExplorerClient transactionsOnly initialData={readExplorerBootstrap()} />;
}
