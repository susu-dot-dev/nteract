import type { PagesD1Database, PagesDurableObjectNamespace } from "../types/pages.d.ts";
import type { CardR2Bucket } from "./card-images.ts";
import type { CatalogEnv } from "./catalog-index.ts";
import type { AssetR2Bucket } from "./image-assets.ts";
import type { ProjectContentEnv } from "./project-content.ts";
import type { NamedDurableObjectNamespace } from "./project-access.ts";

export type HostEnv = ProjectContentEnv & {
  DB?: PagesD1Database;
  PROFILES?: NamedDurableObjectNamespace | PagesDurableObjectNamespace;
  ORG_CATALOGS?: NamedDurableObjectNamespace;
} & CatalogEnv & {
    NOTEBOOK_CLOUD_PUBLIC_ORIGIN?: string;
    PAGES_ASSETS?: AssetR2Bucket & CardR2Bucket;
    PAGES_AUTHSU_URL?: string;
    PAGES_E2E_ONLY?: string;
    PAGES_MEMBER_LISTINGS?: string;
    PAGES_SEARCH_INDEX?: string;
    PAGES_RENDER_LINKS?: string;
    PAGES_ACTIVE_NODES?: string;
    PAGES_COMMENT_INBOX?: string;
    PAGES_MCP_EVENTS?: string;
    PAGES_OAUTH_METADATA_EGRESS?: string;
    PAGES_AUDIT_LOG?: string;
    PAGES_ORG_PROJECTS?: string;
  };

export type CatalogHostEnv = HostEnv &
  CatalogEnv & {
    DB?: PagesD1Database;
    PAGES_SEARCH_INDEX?: string;
    PAGES_COMMENT_INBOX?: string;
  };
