/** Holds how to start one local server, as JSON, for `zli-connect stdio --spec-env`. */
export const MCP_SPEC_ENV_PREFIX = "ZLI_MCP_SPEC_";
/** Holds one header value of a remote server. */
export const MCP_HEADER_ENV_PREFIX = "ZLI_MCP_HEADER_";
/** Every variable that carries a server's credentials: these two, the sign-in grants, and the connected apps' headers. */
export const MCP_CREDENTIAL_ENV = /^ZLI_(?:MCP_SPEC_|MCP_HEADER_|CONNECT_SIGN_IN_|CONNECT_HEADERS$)/iu;
