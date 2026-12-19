import type { Metadata } from "next";
import { EnvironmentClient } from "./environment-client";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ name: string }> }): Promise<Metadata> {
  return { title: `Environment ${(await params).name}` };
}

export default async function EnvironmentPage({ params, searchParams }: { params: Promise<{ name: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { name } = await params;
  const sp = await searchParams;
  const tab = sp["tab"] === "history" ? "history" : sp["tab"] === "compatibility" ? "compatibility" : sp["tab"] === "builds" ? "builds" : "definition";
  // ?new=1&scope=member: the list page's "New environment" (a name with nothing saved yet).
  return <EnvironmentClient name={decodeURIComponent(name)} initialTab={tab} newScope={sp["scope"] === "member" ? "member" : "account"} isNew={sp["new"] === "1"} />;
}
