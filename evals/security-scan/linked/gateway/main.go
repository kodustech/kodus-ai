package main

import (
	"log"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"

	"github.com/acme/edge-gateway/internal/auth"
)

func main() {
	orders, err := url.Parse(os.Getenv("ORDERS_URL"))
	if err != nil {
		log.Fatal(err)
	}
	verifier := auth.NewVerifier([]byte(os.Getenv("JWT_SECRET")))
	proxy := httputil.NewSingleHostReverseProxy(orders)

	mux := http.NewServeMux()
	mux.Handle("/api/orders", verifier.Require(http.StripPrefix("/api", proxy)))
	mux.Handle("/api/orders/", verifier.Require(http.StripPrefix("/api", proxy)))
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	})
	log.Fatal(http.ListenAndServe(":8080", mux))
}
