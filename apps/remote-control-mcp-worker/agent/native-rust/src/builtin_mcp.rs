//! Curated, release-owned MCP identity and installation source.
//! No user-supplied package, registry, or remote launch command.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuiltinMcp {
    pub id: &'static str,
    pub server_name: &'static str,
    pub npm_package: &'static str,
}

pub const CHROME_DEVTOOLS: BuiltinMcp = BuiltinMcp {
    id: "chrome_devtools",
    server_name: "chrome_devtools",
    npm_package: "chrome-devtools-mcp",
};

/// Local trusted launch prepared after installation/owner approval.
/// The command is never decoded from a remote MCP request.
pub struct BuiltinMcpLaunch {
    pub builtin: BuiltinMcp,
    pub command: String,
}
