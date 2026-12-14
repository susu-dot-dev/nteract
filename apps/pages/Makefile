# Pages local development commands. Run `make help`.
#
# Pages is a package in the root pnpm workspace (`@nteract/pages`): install from
# the repository root with `pnpm install --filter @nteract/pages...`. It builds
# with esbuild and runs under `celld`. See README.md ("Run locally") and
# AGENTS.md. This Makefile is a thin front for the pnpm scripts, plus the
# full-stack sign-in loop against a local authsu and the susu_landing frontend.

SHELL := /bin/bash
.DEFAULT_GOAL := help

# Sibling checkouts of the other two halves of the stack. Override on the
# command line: `make full-stack AUTHSU_DIR=~/src/authsu`.
AUTHSU_DIR   ?= $(HOME)/code/authsu
FRONTEND_DIR ?= $(HOME)/code/susu_landing

# Ports. A local authsu trusts exactly http://localhost:9894 as Pages
# (migrations/0004_oauth_v2.sql in authsu), and its UI_ORIGIN is the frontend's
# origin, http://localhost:3000 (DEV_UI_PORT in authsu's Makefile). Neither may
# move. scripts/dev.mjs serves Pages on 9894 unless PAGES_PORT says otherwise,
# so do not export PAGES_PORT when signing in with authsu.
PAGES_PORT    := 9894
AUTHSU_PORT   := 8787
FRONTEND_PORT := 3000
AUTHSU_URL    := http://localhost:$(AUTHSU_PORT)

# Pages checks an MCP client's bearer token by asking authsu to introspect it,
# authenticating as the app client with authsu's APP_CLIENT_SECRET. Without it
# Pages answers 503 "Susu sign-in is unavailable" after the OAuth flow returns.
# `make setup-local` creates the secret in authsu's .dev.vars (under AUTHSU_DIR).
# An exported PAGES_AUTHSU_CLIENT_SECRET wins. The value is read by the recipe's
# shell, so it is never echoed by make. `make dev` and `make full-stack` fail
# early, with instructions, when neither source has it. scripts/dev.mjs copies
# PAGES_AUTHSU_CLIENT_SECRET from the environment into dist/.dev.vars.
#
# authsu writes `APP_CLIENT_SECRET=<base64url>` unquoted; the sed also accepts a
# hand-edited line with one pair of matching quotes or CRLF line endings.
AUTHSU_DEV_VARS := $(AUTHSU_DIR)/.dev.vars
read_authsu_secret = if [ -z "$$PAGES_AUTHSU_CLIENT_SECRET" ] && [ -f "$(AUTHSU_DEV_VARS)" ]; then \
	  PAGES_AUTHSU_CLIENT_SECRET="$$(sed -n -e '/^APP_CLIENT_SECRET=/{' -e 's/\r$$//' -e 's/^APP_CLIENT_SECRET=//' -e 's/^"\(.*\)"$$/\1/' -e "s/^'\(.*\)'$$/\1/" -e 'p;q' -e '}' "$(AUTHSU_DEV_VARS)" 2>/dev/null)" || true; \
	  export PAGES_AUTHSU_CLIENT_SECRET; fi

.PHONY: check-authsu-secret
check-authsu-secret:
	@$(read_authsu_secret); \
	if [ -z "$$PAGES_AUTHSU_CLIENT_SECRET" ]; then \
	  echo "PAGES_AUTHSU_CLIENT_SECRET is not set and no APP_CLIENT_SECRET was found in $(AUTHSU_DEV_VARS)."; \
	  echo "Run 'make setup-local' (creates it in authsu's .dev.vars), point AUTHSU_DIR at your authsu checkout,"; \
	  echo "or export PAGES_AUTHSU_CLIENT_SECRET=<authsu's APP_CLIENT_SECRET>."; \
	  exit 1; \
	fi

# Local state. celld keeps documents under dist/.celld, and dist/.dev.vars is
# rewritten by `pnpm run dev` on every start.
PAGES_STATE := dist/.celld

.PHONY: help
help: ## Show this help
	@awk 'BEGIN{FS=":.*## "} /^[a-zA-Z0-9_-]+:.*## /{printf "  \033[1m%-16s\033[0m %s\n",$$1,$$2}' $(MAKEFILE_LIST)

# ---- setup ------------------------------------------------------------------

# The celld release is pinned once, in scripts/celld-release.mjs; read it from
# there rather than repeating the version here. Node 22.18+ matches the README.
.PHONY: check-tools
check-tools: ## Verify node, pnpm and the pinned celld are installed
	@fail=0; \
	for t in node pnpm celld; do \
	  command -v $$t >/dev/null || { echo "missing required tool: $$t"; fail=1; }; done; \
	[ $$fail -eq 0 ] || exit 1; \
	node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)' \
	  || { echo "node $$(node -v) is older than 22.18"; exit 1; }; \
	want="$$(node -e 'import("./scripts/celld-release.mjs").then(m=>console.log(m.CELLD_RELEASE.version))')" \
	  && have="$$(celld --version 2>/dev/null | grep '^celld ')" \
	  && [ -n "$$want" ] && [ "$$have" = "$$want" ] \
	  || { echo "need $$want (scripts/celld-release.mjs); found '$$have'"; exit 1; }

.PHONY: setup
setup: check-tools ## Patch the installed Wordgard (run `pnpm install` from the repository root first)
	pnpm run setup

# ---- build / local dev ------------------------------------------------------

.PHONY: build
build: ## Build the Pages Worker and viewer into dist/
	pnpm run build

# Rebuild only when the sources no longer match the last build. scripts/build.mjs
# records the source fingerprint it built from as build_id in
# dist/build-receipt.json, so this reuses its notion of "source" (every import,
# the workspace packages and the lockfile) instead of listing globs here.
.PHONY: build-if-stale
build-if-stale:
	@if [ ! -f dist/index.js ] || ! node -e 'import("./scripts/source-fingerprint.mjs").then(({sourceFingerprint})=>{let id;try{id=JSON.parse(require("fs").readFileSync("dist/build-receipt.json","utf8")).build_id}catch{}process.exit(id&&id===sourceFingerprint(process.cwd()).sha256.slice(0,12)?0:1)})'; then \
	  echo "dist/ is missing or older than its sources: building"; $(MAKE) build; \
	else echo "dist/ is current"; fi

.PHONY: dev
dev: check-authsu-secret check-services build-if-stale ## Run Pages on :9894, signing in with the local authsu (:8787) and frontend (:3000). Needs authsu's APP_CLIENT_SECRET
	@$(read_authsu_secret); \
	PAGES_AUTHSU_URL=$(AUTHSU_URL) exec pnpm run dev

.PHONY: setup-local
setup-local: setup-authsu-local ## Prepare the full local stack: authsu secrets + D1 schema, then a Pages build
	@$(MAKE) build-if-stale
	@echo "Pages writes dist/.dev.vars itself on 'make dev' (scripts/dev.mjs)."

.PHONY: db-reset
db-reset: ## Delete local Pages state (documents and sessions under dist/.celld). Local only.
	rm -rf $(PAGES_STATE)

# ---- the other two halves ---------------------------------------------------
# These run authsu's own make targets so there is one definition of how each
# is brought up. authsu's `dev` and the frontend's `dev` block, so they are
# meant for their own terminals; `full-stack` below starts them for you.

.PHONY: setup-authsu-local
setup-authsu-local: ## One-time authsu setup: .dev.vars secrets and the local D1 schema
	$(MAKE) -C $(AUTHSU_DIR) setup-local migrate-local

.PHONY: authsu-reset
authsu-reset: ## Delete authsu's local database and re-apply migrations (drops every local account and passkey)
	$(MAKE) -C $(AUTHSU_DIR) db-reset migrate-local

.PHONY: authsu-dev
authsu-dev: ## Run authsu on :8787 (blocks; own terminal)
	$(MAKE) -C $(AUTHSU_DIR) dev

.PHONY: frontend-dev
frontend-dev: ## Run the susu_landing frontend on :3000 (blocks; own terminal)
	cd $(FRONTEND_DIR) && pnpm dev

# ---- full stack -------------------------------------------------------------

.PHONY: status
status: ## Show what is listening on the three ports
	@for p in $(FRONTEND_PORT):frontend $(AUTHSU_PORT):authsu $(PAGES_PORT):pages; do \
	  port=$${p%%:*}; name=$${p##*:}; \
	  if curl -s -m2 -o /dev/null http://localhost:$$port/; then echo "  up    $$name :$$port"; \
	  else echo "  down  $$name :$$port"; fi; done

.PHONY: check-services
check-services: ## Fail unless authsu (:8787) and the frontend (:3000) answer
	@fail=0; \
	curl -fsS -m5 $(AUTHSU_URL)/.well-known/openid-configuration >/dev/null \
	  || { echo "authsu is not answering on $(AUTHSU_URL): run 'make authsu-dev' (or 'make full-stack')"; fail=1; }; \
	curl -fsS -m5 -o /dev/null http://localhost:$(FRONTEND_PORT)/ \
	  || { echo "frontend is not answering on :$(FRONTEND_PORT): run 'make frontend-dev' (or 'make full-stack')"; fail=1; }; \
	exit $$fail

# authsu and the frontend each start their own children (wrangler, workerd,
# rsbuild), so each half runs in its own session (setsid) and is stopped by
# process group. Pages runs in the foreground, so Ctrl-C reaches it directly.
.PHONY: full-stack
full-stack: check-tools setup-authsu-local check-authsu-secret build-if-stale ## Start authsu, the frontend and Pages together (Ctrl-C stops all three)
	@command -v setsid >/dev/null || { echo "setsid (util-linux) is required; use 'make authsu-dev' and 'make frontend-dev' in their own terminals"; exit 1; }; \
	pids=""; trap 'trap - INT TERM EXIT; for p in $$pids; do kill -- -$$p 2>/dev/null; done' INT TERM EXIT; \
	setsid $(MAKE) -C $(AUTHSU_DIR) dev DEV_UI_PORT=$(FRONTEND_PORT) & pids="$$pids $$!"; \
	setsid bash -c 'cd "$$1" && exec pnpm dev' _ $(FRONTEND_DIR) & pids="$$pids $$!"; \
	for i in $$(seq 1 60); do \
	  curl -fsS -m2 $(AUTHSU_URL)/.well-known/openid-configuration >/dev/null 2>&1 && break; sleep 1; done; \
	$(read_authsu_secret); \
	PAGES_AUTHSU_URL=$(AUTHSU_URL) pnpm run dev

# ---- verification -----------------------------------------------------------

.PHONY: typecheck
typecheck: ## Type-check Pages
	pnpm run typecheck

.PHONY: test
test: ## Unit tests
	pnpm test

.PHONY: test-properties
test-properties: ## Property-based model and sync tests
	pnpm run test:properties

.PHONY: e2e
e2e: ## Browser suites (ARGS="sharing wordgard" to pick suites; `ARGS=--list` lists them)
	pnpm run e2e -- $(ARGS)

.PHONY: clean
clean: ## Remove the build output so the next `make build` is full (keeps local state; see db-reset)
	rm -f dist/index.js dist/build-receipt.json
