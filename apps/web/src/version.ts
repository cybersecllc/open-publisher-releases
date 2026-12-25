import { version } from "../../../package.json";

/**
 * The application version (#185).
 *
 * This is the one place the version is spelled: it is read from the repository `package.json`, which
 * is what a release bump edits. Every consumer — the `.opub` manifest in `io/session.ts`, the
 * emergency backup — imports this constant instead of repeating a literal, so the version written
 * into saved documents cannot drift from the package it was built from.
 */
export const OPUB_APP_VERSION: string = version;
