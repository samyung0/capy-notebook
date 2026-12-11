package mcpserver

import (
	"context"
	_ "embed"
	"maps"
	"slices"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
)

// The canvas viewer (todo-canvas-mcp.md §6.6): an MCP App page hosts show
// edit_canvas's and create_canvas's results in. `pnpm gen:mcp-viewer` builds
// it from src/mcp-viewer into one HTML file that loads nothing from the
// network (it declares no CSP domains); it reads the board with the app-only
// view_canvas and opens the canvas in Capy with the host's ui/open-link.
//
//go:embed viewer/canvas.html
var canvasViewer string

const (
	// appMIME is an MCP App page's resource type.
	appMIME = "text/html;profile=mcp-app"
	// uiExtension is the MCP Apps extension, advertised in the server's
	// capabilities.
	uiExtension = "io.modelcontextprotocol/ui"
)

// serverCapabilities are the SDK's default (logging) and MCP Apps.
func serverCapabilities() *mcp.ServerCapabilities {
	caps := &mcp.ServerCapabilities{Logging: &mcp.LoggingCapabilities{}}
	caps.AddExtension(uiExtension, map[string]any{"mimeTypes": []string{appMIME}})
	return caps
}

// addViewers serves the viewer pages as resources.
func addViewers(s *mcp.Server) {
	s.AddResource(&mcp.Resource{
		URI: agenttools.MCPCanvasViewer, Name: "canvas-viewer", Title: "Canvas viewer", MIMEType: appMIME,
		Description: "Draws the canvas edit_canvas or create_canvas wrote, with a link to open it in Capy.",
	}, func(context.Context, *mcp.ReadResourceRequest) (*mcp.ReadResourceResult, error) {
		return &mcp.ReadResourceResult{Contents: []*mcp.ResourceContents{{
			URI: agenttools.MCPCanvasViewer, MIMEType: appMIME, Text: canvasViewer,
			Meta: mcp.Meta{"ui": map[string]any{"prefersBorder": true}},
		}}}, nil
	})
}

// runsApps reports whether a request's client may show MCP Apps. Under
// protocol 2026-07-28 every request carries its client's capabilities, which
// name the Apps extension when it does. A request under an older protocol
// carries none (this server is stateless, and the client's initialize came on
// another request), so it may: view_canvas then keeps the board out of its
// text content (bind), which the spec gives to the model.
func runsApps(caps *mcp.ClientCapabilities) bool {
	if caps == nil {
		return true
	}
	_, ok := caps.Extensions[uiExtension]
	return ok
}

// withoutApps lists a client that shows no MCP Apps its tools without them,
// the spec's text-only fallback: no app-only tool, and no tool's ui meta.
// bind refuses such a client's call to an app-only tool.
func withoutApps(next mcp.MethodHandler) mcp.MethodHandler {
	return func(ctx context.Context, method string, req mcp.Request) (mcp.Result, error) {
		res, err := next(ctx, method, req)
		list, isList := res.(*mcp.ListToolsResult)
		r, _ := req.(*mcp.ListToolsRequest)
		if err != nil || !isList || r == nil || runsApps(r.ClientCapabilities()) {
			return res, err
		}
		plain := *list
		plain.Tools = make([]*mcp.Tool, 0, len(list.Tools))
		for _, tool := range list.Tools {
			ui, _ := tool.Meta["ui"].(map[string]any)
			if ui == nil {
				plain.Tools = append(plain.Tools, tool)
				continue
			}
			if seen, _ := ui["visibility"].([]string); seen != nil && !slices.Contains(seen, "model") {
				continue
			}
			copied := *tool
			copied.Meta = maps.Clone(tool.Meta)
			delete(copied.Meta, "ui")
			if len(copied.Meta) == 0 {
				copied.Meta = nil
			}
			plain.Tools = append(plain.Tools, &copied)
		}
		return &plain, nil
	}
}
