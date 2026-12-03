package store

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// MCPConnectionLapseDays is how long a connection may go unused before the
// MCP chain refuses it as if revoked (Epo 2026-12-01, D22).
const MCPConnectionLapseDays = 30

var (
	// ErrMCPConnectionRevoked: the user revoked this app's newest connection.
	ErrMCPConnectionRevoked = errors.New("mcp connection revoked")
	// ErrMCPConnectionLapsed: the newest connection went unused for
	// MCPConnectionLapseDays.
	ErrMCPConnectionLapsed = errors.New("mcp connection lapsed")
	// ErrMCPConnectionNotReconnectable: only an app's newest connection, and
	// only once revoked or lapsed, can be reconnected.
	ErrMCPConnectionNotReconnectable = errors.New("mcp connection is live or superseded")
)

// MCPConnection is one outside agent's OAuth client a user let act as them
// through /mcp (todo-mcp.md §3). State is live, revoked or lapsed; only the
// newest row for a client counts, older rows are history.
type MCPConnection struct {
	ID            string     `json:"id"`
	ClientID      string     `json:"clientId" doc:"The OAuth client id: a metadata document URL (CIMD) or the id Clerk issued (DCR)"`
	ClientName    *string    `json:"clientName" doc:"The client's own name from its metadata; null until read"`
	ClientLogoURL *string    `json:"clientLogoUrl" doc:"The client's own logo from its metadata; null until read"`
	ClientApp     *string    `json:"clientApp" enum:"claude,claude_code,chatgpt,codex,vscode,cursor,zed" doc:"The official app the client is, recognised from its CIMD client id or its DCR redirect URIs, never its name; null when it is none of them or its metadata was not read"`
	Registration  string     `json:"registration" enum:"cimd,dcr"`
	Scopes        []string   `json:"scopes" nullable:"false"`
	State         string     `json:"state" enum:"live,revoked,lapsed"`
	CreatedAt     time.Time  `json:"createdAt"`
	LastUsedAt    time.Time  `json:"lastUsedAt"`
	RevokedAt     *time.Time `json:"revokedAt"`
}

var mcpConnectionCols = `id, client_id, client_name, client_logo_url, client_app, registration, scopes,
	CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
		WHEN last_used_at < now() - make_interval(days => ` + strconv.Itoa(MCPConnectionLapseDays) + `) THEN 'lapsed'
		ELSE 'live' END,
	created_at, last_used_at, revoked_at`

func scanMCPConnection(row pgx.Row) (MCPConnection, error) {
	var c MCPConnection
	err := row.Scan(&c.ID, &c.ClientID, &c.ClientName, &c.ClientLogoURL, &c.ClientApp, &c.Registration, &c.Scopes,
		&c.State, &c.CreatedAt, &c.LastUsedAt, &c.RevokedAt)
	return c, err
}

// newestMCPConnection is the row that decides a user's connection to a client.
const newestMCPConnection = `SELECT id FROM mcp_connections WHERE user_id=$1 AND client_id=$2
	ORDER BY created_at DESC, id DESC LIMIT 1`

// MCPAccountAllowed admits an existing account only (D2): unlike the app's
// session path, the MCP chain provisions nothing for a Clerk identity that
// never opened Capy. code is account_not_found or the lifecycle lock code.
func (s *Store) MCPAccountAllowed(ctx context.Context, userID string) (bool, string, error) {
	var deletedAt, suspendedAt, deletionRequestedAt *time.Time
	err := s.pool.QueryRow(ctx,
		`SELECT deleted_at, suspended_at, deletion_requested_at FROM users WHERE id=$1`,
		userID).Scan(&deletedAt, &suspendedAt, &deletionRequestedAt)
	if isNoRows(err) {
		return false, "account_not_found", nil
	}
	if err != nil {
		return false, "", err
	}
	if code := lockedSessionCode(deletedAt, deletionRequestedAt, suspendedAt); code != "" {
		return false, code, nil
	}
	return true, "", nil
}

// mcpTouchInterval is how stale last_used_at may get before a call moves it,
// so a busy connection writes its row about once a minute, not per message.
const mcpTouchInterval = "1 minute"

// AdmitMCPConnection is the per-request connection check: the newest row for
// the user and client must be neither revoked nor lapsed. An admitted call
// moves last_used_at to now when it is over a minute old and sets the row's
// scopes to the token's when they differ, so a re-consented grant shows as
// granted and a reconnected row takes its scopes from its next call. With no
// row yet, the first authorized call makes one (the plan's fallback while
// Clerk's consent Allow cannot run Capy code). It returns the connection id,
// and created when this call made the row.
func (s *Store) AdmitMCPConnection(ctx context.Context, userID, clientID string, scopes []string) (id string, created bool, err error) {
	var revoked, lapsed bool
	err = s.pool.QueryRow(ctx, `WITH newest AS (
			SELECT id, revoked_at, last_used_at, scopes FROM mcp_connections WHERE user_id=$1 AND client_id=$2
			ORDER BY created_at DESC, id DESC LIMIT 1
		), touched AS (
			UPDATE mcp_connections c SET last_used_at=now(), scopes=$4
			FROM newest n
			WHERE c.id=n.id AND n.revoked_at IS NULL AND n.last_used_at >= now() - make_interval(days => $3)
			  AND (n.last_used_at < now() - interval '`+mcpTouchInterval+`' OR n.scopes IS DISTINCT FROM $4)
		)
		SELECT id, revoked_at IS NOT NULL, last_used_at < now() - make_interval(days => $3) FROM newest`,
		userID, clientID, MCPConnectionLapseDays, scopes).Scan(&id, &revoked, &lapsed)
	switch {
	case err == nil && revoked:
		return "", false, ErrMCPConnectionRevoked
	case err == nil && lapsed:
		return "", false, ErrMCPConnectionLapsed
	case !isNoRows(err):
		return id, false, err
	}
	err = s.inTx(ctx, func(tx pgx.Tx) error {
		if err := lockMCPClient(ctx, tx, userID, clientID); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `SELECT id, revoked_at IS NOT NULL, last_used_at < now() - make_interval(days => $3)
			FROM mcp_connections WHERE id=(`+newestMCPConnection+`)`,
			userID, clientID, MCPConnectionLapseDays).Scan(&id, &revoked, &lapsed)
		switch {
		case isNoRows(err):
			id, err = createMCPConnection(ctx, tx, userID, clientID, scopes)
			created = err == nil
			return err
		case err != nil:
			return err
		case revoked:
			return ErrMCPConnectionRevoked
		case lapsed:
			return ErrMCPConnectionLapsed
		}
		// A concurrent first call made it between the two reads.
		return nil
	})
	return id, created && err == nil, err
}

// SetMCPConnectionClient saves what a client says about itself and the
// official app it is on every one of the user's rows for it, read once after
// its first call made a row (mcpserver/clients.go): the metadata is the
// client's, and a reconnect made during the read copied none. nil leaves a
// value unknown.
func (s *Store) SetMCPConnectionClient(ctx context.Context, userID, clientID string, name, logoURL, app *string) error {
	_, err := s.pool.Exec(ctx, `UPDATE mcp_connections SET client_name=$3, client_logo_url=$4, client_app=$5
		WHERE user_id=$1 AND client_id=$2`, userID, clientID, name, logoURL, app)
	return err
}

// MCPConnectionUser returns the user of a connection that is neither revoked
// nor lapsed, for a request that names the connection itself rather than
// carrying its token: a download link (todo-mcp.md §5, download_file). It
// moves nothing; an unknown id is ErrNotFound.
func (s *Store) MCPConnectionUser(ctx context.Context, connectionID string) (string, error) {
	var userID string
	var revoked, lapsed bool
	err := s.pool.QueryRow(ctx, `SELECT user_id, revoked_at IS NOT NULL,
			last_used_at < now() - make_interval(days => $2)
		FROM mcp_connections WHERE id=$1`, connectionID, MCPConnectionLapseDays).Scan(&userID, &revoked, &lapsed)
	switch {
	case isNoRows(err):
		return "", ErrNotFound
	case err != nil:
		return "", err
	case revoked:
		return "", ErrMCPConnectionRevoked
	case lapsed:
		return "", ErrMCPConnectionLapsed
	}
	return userID, nil
}

// createMCPConnection is the one place a connection starts, so the row can
// move to the consent page's Allow once Capy can run code there (§3).
func createMCPConnection(ctx context.Context, tx pgx.Tx, userID, clientID string, scopes []string) (string, error) {
	registration := "dcr"
	if strings.HasPrefix(clientID, "https://") {
		registration = "cimd"
	}
	id := uuid.NewString()
	_, err := tx.Exec(ctx, `INSERT INTO mcp_connections (id, user_id, client_id, registration, scopes)
		VALUES ($1, $2, $3, $4, $5)`, id, userID, clientID, registration, scopes)
	return id, err
}

// lockMCPClient serializes the connection decisions for one user and client,
// so two first calls make one row and a reconnect races no other.
func lockMCPClient(ctx context.Context, tx pgx.Tx, userID, clientID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		"mcp-connection:"+userID+":"+clientID)
	return err
}

// MCPConnectionClient is the OAuth client id of one of the user's
// connections; another's, or an unknown one, is ErrNotFound.
func (s *Store) MCPConnectionClient(ctx context.Context, userID, id string) (string, error) {
	var client string
	err := s.pool.QueryRow(ctx, `SELECT client_id FROM mcp_connections WHERE id=$1 AND user_id=$2`, id, userID).Scan(&client)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return client, err
}

// ListMCPConnections lists the user's connections, history included, newest
// first.
func (s *Store) ListMCPConnections(ctx context.Context, userID string) ([]MCPConnection, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+mcpConnectionCols+` FROM mcp_connections
		WHERE user_id=$1 ORDER BY created_at DESC, id DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MCPConnection{}
	for rows.Next() {
		c, err := scanMCPConnection(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// RevokeMCPConnection revokes one of the user's connections; revoking it
// again keeps the first time. The next MCP request with that client fails.
func (s *Store) RevokeMCPConnection(ctx context.Context, userID, id string) (MCPConnection, error) {
	c, err := scanMCPConnection(s.pool.QueryRow(ctx, `UPDATE mcp_connections
		SET revoked_at=COALESCE(revoked_at, now())
		WHERE id=$1 AND user_id=$2
		RETURNING `+mcpConnectionCols, id, userID))
	if isNoRows(err) {
		return MCPConnection{}, ErrNotFound
	}
	return c, err
}

// ReconnectMCPConnection reopens a revoked or lapsed connection as a new row
// with the same client; the old row stays as history. The new row starts with
// the old scopes, and its next call sets them to its token's.
func (s *Store) ReconnectMCPConnection(ctx context.Context, userID, id string) (MCPConnection, error) {
	var out MCPConnection
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		old, err := scanMCPConnection(tx.QueryRow(ctx, `SELECT `+mcpConnectionCols+`
			FROM mcp_connections WHERE id=$1 AND user_id=$2`, id, userID))
		if isNoRows(err) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if err := lockMCPClient(ctx, tx, userID, old.ClientID); err != nil {
			return err
		}
		var newest string
		if err := tx.QueryRow(ctx, newestMCPConnection, userID, old.ClientID).Scan(&newest); err != nil {
			return err
		}
		if newest != old.ID || old.State == "live" {
			return ErrMCPConnectionNotReconnectable
		}
		newID, err := createMCPConnection(ctx, tx, userID, old.ClientID, old.Scopes)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE mcp_connections SET client_name=$2, client_logo_url=$3, client_app=$4
			WHERE id=$1`, newID, old.ClientName, old.ClientLogoURL, old.ClientApp); err != nil {
			return err
		}
		out, err = scanMCPConnection(tx.QueryRow(ctx, `SELECT `+mcpConnectionCols+`
			FROM mcp_connections WHERE id=$1`, newID))
		return err
	})
	return out, err
}
