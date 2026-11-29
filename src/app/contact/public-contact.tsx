"use client";

import { useConvexAuth, useQuery } from "convex/react";
import { api } from "@convex/_generated/api";
import { ContactForm } from "@/components/contact/contact-form";

/** The form, answered at the account's address when signed in, at one given otherwise. */
export function PublicContact() {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const me = useQuery(api.users.me, isAuthenticated ? {} : "skip");
  // Not yet known whether someone is signed in: nothing asked of them meanwhile.
  if (isLoading || (isAuthenticated && me === undefined)) return null;
  return <ContactForm from="top" accountEmail={me?.email ?? null} />;
}
