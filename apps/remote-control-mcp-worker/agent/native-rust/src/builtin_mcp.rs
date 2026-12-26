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

// The same official package is used for each explicitly selected source.
// Each identity owns its own local consent and live instance; historical
// managed IDs and existing instance/receipt matching remain unchanged.
#[cfg(windows)]
pub const CHROME_DEVTOOLS_SHARED_CHROME: BuiltinMcp = BuiltinMcp {
    id: "chrome_devtools_shared_chrome",
    ..CHROME_DEVTOOLS
};
#[cfg(windows)]
pub const CHROME_DEVTOOLS_SHARED_EDGE: BuiltinMcp = BuiltinMcp {
    id: "chrome_devtools_shared_edge",
    ..CHROME_DEVTOOLS
};
impl BuiltinMcp {
    pub(crate) fn is_shared_browser(self) -> bool {
        matches!(
            self.id,
            "chrome_devtools_shared_chrome" | "chrome_devtools_shared_edge"
        )
    }
}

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
