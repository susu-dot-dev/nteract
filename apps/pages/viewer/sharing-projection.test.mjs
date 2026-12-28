import assert from "node:assert/strict";
import test from "node:test";
import {
  directMemberLabel,
  duplicateDirectMemberNames,
  linkAccessProjection,
  organizationSharingProjection,
} from "./sharing-projection.ts";

const acme = { id: "org-acme", name: "Acme Research" };
const organizationOwner = {
  access: { canManageAccess: true },
  organizationOptions: [acme],
  organizationProof: { [acme.id]: "verified" },
  organizationAccess: null,
};
test("organization link access offers only proven organizations, keyed so no domain can collide", () => {
  const view = organizationSharingProjection(organizationOwner);
  assert.equal(view.selected, "");
  assert.deepEqual(view.options, [
    {
      value: "org:org-acme",
      label: "Anyone in Acme Research with the link",
      disabled: false,
      id: acme.id,
      name: acme.name,
    },
  ]);
  assert.equal(
    organizationSharingProjection({
      ...organizationOwner,
      organizationOptions: [{ id: "a:b", name: "Colon" }],
    }).options[0].value,
    "org:a%3Ab",
  );
  for (const value of [
    { ...organizationOwner, organizationOptions: [] },
    { ...organizationOwner, organizationOptions: undefined },
    { ...organizationOwner, organizationOptions: [{ id: "", name: "x" }, { id: "y" }] },
    { ...organizationOwner, access: { canManageAccess: false } },
  ])
    assert.equal(organizationSharingProjection(value), null);
  assert.equal(
    organizationSharingProjection({
      ...organizationOwner,
      organizationOptions: [acme, { ...acme, name: "Again" }],
    }).options.length,
    1,
  );
});
test("a stored organization the owner can't prove stays visible, flagged and withdrawable", () => {
  const stored = { ...acme, role: "editor" };
  const proven = organizationSharingProjection({
    ...organizationOwner,
    organizationAccess: stored,
    organizationAccessOwnerVerified: true,
  });
  assert.equal(proven.selected, "org:org-acme");
  assert.deepEqual(proven.stored, stored);
  assert.equal(proven.unverified, false);
  for (const [proof, expired] of [
    ["expired", acme.name],
    ["missing", null],
  ]) {
    const lapsed = organizationSharingProjection({
      ...organizationOwner,
      organizationOptions: [],
      organizationProof: { [acme.id]: proof },
      organizationAccess: stored,
      organizationAccessOwnerVerified: false,
    });
    assert.equal(lapsed.selected, "org:org-acme");
    assert.equal(lapsed.unverified, true);
    assert.equal(lapsed.expired, expired);
    assert.equal(lapsed.options[0].disabled, true);
  }
});
test("Link access control lists Restricted and proven organizations", () => {
  const open = linkAccessProjection(organizationOwner);
  assert.deepEqual(
    open.options.map(({ value, kind, disabled }) => [value, kind, disabled]),
    [
      ["", undefined, false],
      ["org:org-acme", "organization", false],
    ],
  );
  assert.equal(open.selected, "");
  assert.equal(open.role, null);
  assert.equal(open.organization, null);
  assert.equal(open.unverified, false);
  const organizationSet = linkAccessProjection({
    ...organizationOwner,
    organizationAccess: { ...acme, role: "commenter" },
    organizationAccessOwnerVerified: true,
  });
  assert.equal(organizationSet.selected, "org:org-acme");
  assert.deepEqual(organizationSet.organization, { ...acme, role: "commenter" });
  assert.equal(organizationSet.role, "commenter");
  assert.equal(linkAccessProjection({ access: { canManageAccess: true } }), null);
  assert.deepEqual(
    linkAccessProjection({
      ...organizationOwner,
      organizationOptions: [],
      organizationProof: { [acme.id]: "expired" },
      organizationAccess: { ...acme, role: "viewer" },
      organizationAccessOwnerVerified: false,
    }).expired,
    { kind: "organization", name: acme.name },
  );
});

test("missing profile names are neutral and explicit names are trusted", () => {
  const principal = "user:authsu:cccccccc-0000-4000-8000-000000000009";
  assert.deepEqual(directMemberLabel(principal, { displayName: "  " }), {
    label: "Account cccccccc-0000-4000-8000-000000000009",
    detail: "",
  });
  assert.deepEqual(directMemberLabel(principal, { displayName: principal }), {
    label: principal,
    detail: "",
  });
  assert.equal(directMemberLabel(principal, { displayName: "n".repeat(200) }).label.length, 128);
});

test("unique named members omit account references unless disambiguation is requested", () => {
  const principal = "user:authsu:06006509-12e6-4071-8387-e5721df0beaa";
  const unique = directMemberLabel(principal, { displayName: "Jean Du Plessis" });
  assert.deepEqual(unique, {
    label: "Jean Du Plessis",
    detail: "",
  });
  assert.equal("actionLabel" in unique, false);
  assert.equal("title" in unique, false);

  const disambiguated = directMemberLabel(
    principal,
    { displayName: "Jean Du Plessis" },
    { disambiguate: true },
  );
  assert.deepEqual(disambiguated, {
    label: "Jean Du Plessis",
    actionLabel: "Jean Du Plessis, Account 06006509-12e6-4071-8387-e5721df0beaa",
    title: "Jean Du Plessis, Account 06006509-12e6-4071-8387-e5721df0beaa",
    detail: "Account 06006509-12e6-4071-8387-e5721df0beaa",
  });

  const withEmail = directMemberLabel(principal, {
    displayName: "Jean Du Plessis",
    email: "jean@example.com",
  });
  assert.deepEqual(withEmail, {
    label: "Jean Du Plessis",
    detail: "jean@example.com",
  });

  const disambiguatedWithEmail = directMemberLabel(
    principal,
    { displayName: "Jean Du Plessis", email: "jean@example.com" },
    { disambiguate: true },
  );
  assert.deepEqual(disambiguatedWithEmail, {
    label: "Jean Du Plessis",
    actionLabel: "Jean Du Plessis, jean@example.com",
    title: "Jean Du Plessis, jean@example.com",
    detail: "jean@example.com",
  });
});

test("duplicateDirectMemberNames detects case-insensitive collisions including the owner", () => {
  const longPrefix = "a".repeat(128);
  const duplicates = duplicateDirectMemberNames([
    { principal: "user:authsu:owner", displayName: "Kyle Kelley" },
    { principal: "user:authsu:1", displayName: "  kyle kelley " },
    { principal: "user:authsu:2", displayName: "Alex" },
    { principal: "user:authsu:3", displayName: "ALEX" },
    { principal: "user:authsu:4", displayName: "Jean Du Plessis" },
    { principal: "user:authsu:5", displayName: "   " },
    { principal: "user:authsu:6", displayName: "   " },
    { principal: "user:authsu:7", displayName: "user:authsu:7" },
    { principal: "user:authsu:7", displayName: "user:authsu:7" },
    { principal: "user:authsu:8", displayName: `${longPrefix}1` },
    { principal: "user:authsu:9", displayName: `${longPrefix}2` },
  ]);
  assert.deepEqual([...duplicates].sort(), [longPrefix, "alex", "kyle kelley", "user:authsu:7"]);

  const principal = "user:authsu:4dfe774d-a9a5-4bb0-a280-f2a64964f6c5";
  assert.deepEqual(
    directMemberLabel(
      principal,
      { displayName: "Jean Du Plessis" },
      { duplicateNames: duplicates },
    ),
    { label: "Jean Du Plessis", detail: "" },
  );
  assert.deepEqual(
    directMemberLabel(principal, { displayName: "Alex" }, { duplicateNames: duplicates }),
    {
      label: "Alex",
      actionLabel: "Alex, Account 4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
      title: "Alex, Account 4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
      detail: "Account 4dfe774d-a9a5-4bb0-a280-f2a64964f6c5",
    },
  );
});
