package observer

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/binary"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func wantTooLarge(t *testing.T, err error) {
	t.Helper()
	var refused *ProbeRefusedError
	if !errors.As(err, &refused) || refused.Code != "result_too_large" {
		t.Fatalf("err = %v, want result_too_large", err)
	}
}

func TestACompressedAnswerIsCountedAfterItExpands(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		z := gzip.NewWriter(w)
		_, _ = z.Write(make([]byte, 4<<20))
		_ = z.Close()
	}))
	t.Cleanup(srv.Close)
	target := Target{Service: "api", Port: 3000, Kind: "http", Address: strings.TrimPrefix(srv.URL, "http://")}

	_, err := New(Config{Targets: []Target{target}, maxRead: 1 << 20}).Run(context.Background(), step, httpProbe("GET", "/"))
	wantTooLarge(t, err)

	res, err := New(Config{Targets: []Target{target}}).Run(context.Background(), step, httpProbe("GET", "/"))
	if err != nil || res.HTTP.Headers[HeaderBodyTruncated] != "4194304" {
		t.Fatalf("an answer under the limit: %+v, %v", res, err)
	}
}

type wideConn struct{ *fakeConn }

func (c wideConn) QueryContext(context.Context, string, []driver.NamedValue) (driver.Rows, error) {
	rows := &fakeRows{cols: []string{"body"}}
	for range 20 {
		rows.data = append(rows.data, []driver.Value{bytes.Repeat([]byte("a"), 1<<20)})
	}
	return rows, nil
}

type wideDriver struct{}

func (wideDriver) Open(string) (driver.Conn, error) { return wideConn{&fakeConn{&fakeDB{}}}, nil }

func TestAnSQLResultIsBoundedByItsBytes(t *testing.T) {
	sql.Register("observer-wide", wideDriver{})
	r := New(Config{
		Targets: []Target{{Service: "db", Port: 5432, Kind: "postgres", Address: "127.0.0.1:1"}},
		OpenSQL: func(Target) (*sql.DB, error) { return sql.Open("observer-wide", "") },
	})
	_, err := r.Run(context.Background(), step, sqlProbe("SELECT body FROM notes"))
	wantTooLarge(t, err)
}

func TestTheDriverRefusesAnOversizedMessage(t *testing.T) {
	cfg, err := pgx.ParseConfig("postgres://u:p@127.0.0.1:1/d?sslmode=disable")
	if err != nil {
		t.Fatal(err)
	}
	BoundMessages(cfg)
	header := binary.BigEndian.AppendUint32([]byte{'D'}, MaxSQLMessage+1+4)
	if _, err := cfg.BuildFrontend(bytes.NewReader(header), &bytes.Buffer{}).Receive(); err == nil || !strings.Contains(err.Error(), "expected at most") {
		t.Fatalf("Receive = %v, want the size refused before the body is read", err)
	}
}
