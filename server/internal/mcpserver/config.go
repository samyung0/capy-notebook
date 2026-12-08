// Package mcpserver serves Capy's MCP endpoint for outside agents (Claude,
// ChatGPT, Claude Code, Cursor) on the gateway: its own hosts, its own
// middleware chain outside the session middleware and the global limiter,
// Clerk-issued OAuth tokens, and tools that run as in-process requests
// through the app router (todo-mcp.md §1–§3, openwiki/mcp.md).
package mcpserver

import (
	"errors"
	"fmt"
	"net"
	"net/url"
	"slices"
	"strings"
)

// The two scopes Capy defines in Clerk (D5).
const (
	ScopeRead  = "capy:read"
	ScopeWrite = "capy:write"
)

// Config is the MCP endpoint's deployment settings (MCP_HOSTS,
// MCP_RESOURCE_URL, MCP_CLERK_ISSUER, MCP_LINK_SECRET). The zero value serves
// no MCP host.
type Config struct {
	// Hosts are the host names (no port) that serve only the MCP paths, such
	// as mcp.capynotebook.com; every other host answers 404 to those paths.
	Hosts []string
	// ResourceURL is the URL users give their client, such as
	// https://mcp.capynotebook.com/mcp: the protected resource metadata's
	// resource and the audience every token must carry.
	ResourceURL string
	// Issuer is the Clerk instance's Frontend API origin, the authorization
	// server the metadata names and every token's iss.
	Issuer string
	// LinkSecret signs download links (/dl/{token}): MCP_LINK_SECRET, a key
	// only the gateway holds, so no other service's leak can mint them.
	LinkSecret []byte
	// BoardRenderURL is the board render service (BOARD_RENDER_URL), which
	// draws the picture of a question canvas an agent drew; required with
	// the hosts.
	BoardRenderURL string
}

// Enabled reports whether any host serves MCP.
func (c Config) Enabled() bool { return len(c.Hosts) > 0 }

// Validate checks a deployment's settings: all three or none, an absolute
// resource URL on one of the hosts, an https issuer origin, and with them a
// link secret of at least 32 characters and the board render service's
// origin.
func (c Config) Validate() error {
	if !c.Enabled() && c.ResourceURL == "" && c.Issuer == "" {
		return nil
	}
	if !c.Enabled() || c.ResourceURL == "" || c.Issuer == "" {
		return errors.New("MCP_HOSTS, MCP_RESOURCE_URL and MCP_CLERK_ISSUER must be set together")
	}
	if len(c.LinkSecret) < 32 {
		return errors.New("MCP_LINK_SECRET must be at least 32 characters when MCP_HOSTS is set (openssl rand -hex 32)")
	}
	if render, err := url.Parse(c.BoardRenderURL); err != nil || (render.Scheme != "http" && render.Scheme != "https") ||
		render.Host == "" || render.Path != "" {
		return errors.New("BOARD_RENDER_URL must be the board render service's origin, such as http://board-render:8095, when MCP_HOSTS is set")
	}
	for _, host := range c.Hosts {
		if host == "" || host != strings.ToLower(host) || strings.ContainsAny(host, ":/") {
			return fmt.Errorf("MCP_HOSTS entry %q must be a lower-case host name without a port", host)
		}
	}
	resource, err := url.Parse(c.ResourceURL)
	if err != nil || (resource.Scheme != "https" && resource.Scheme != "http") || resource.Host == "" ||
		resource.RawQuery != "" || resource.Fragment != "" {
		return errors.New("MCP_RESOURCE_URL must be an absolute http(s) URL without a query or fragment")
	}
	if !slices.Contains(c.Hosts, resource.Hostname()) {
		return errors.New("MCP_RESOURCE_URL must be on one of MCP_HOSTS")
	}
	if resource.Path != "/mcp" {
		return errors.New("MCP_RESOURCE_URL must name the /mcp path")
	}
	issuer, err := url.Parse(c.Issuer)
	if err != nil || issuer.Scheme != "https" || issuer.Host == "" || issuer.Path != "" ||
		issuer.RawQuery != "" || issuer.Fragment != "" {
		return errors.New("MCP_CLERK_ISSUER must be an https origin, such as https://clerk.capynotebook.com")
	}
	return nil
}

// isHost reports whether a request's Host names one of the MCP hosts.
func (c Config) isHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	return slices.Contains(c.Hosts, strings.ToLower(host))
}

// metadataURL is where the protected resource metadata is served: the root
// well-known path on the resource's origin.
func (c Config) metadataURL() string {
	return c.origin() + metadataPath
}

// origin is the resource URL's scheme and host, where the download links
// point too.
func (c Config) origin() string {
	resource, _ := url.Parse(c.ResourceURL)
	return resource.Scheme + "://" + resource.Host
}
