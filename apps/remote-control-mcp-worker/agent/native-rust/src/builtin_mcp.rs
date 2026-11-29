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

/// Trusted local source; never decoded from signed WSS arguments.
pub enum BuiltinMcpLaunch {
    Fixture {
        builtin: BuiltinMcp,
        command: String,
    },
    Installed {
        builtin: BuiltinMcp,
        identity_parent: std::path::PathBuf,
        device_id: String,
    },
}
impl BuiltinMcpLaunch {
    pub(crate) fn builtin(&self) -> BuiltinMcp {
        match self {
            Self::Fixture { builtin, .. } | Self::Installed { builtin, .. } => *builtin,
        }
    }
}
