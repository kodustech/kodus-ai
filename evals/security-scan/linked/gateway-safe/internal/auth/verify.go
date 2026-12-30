package auth

import (
	"errors"
	"strings"

	"github.com/golang-jwt/jwt/v5"
)

type Claims struct {
	Tenant string `json:"tenant"`
	Admin  bool   `json:"admin"`
	jwt.RegisteredClaims
}

type Verifier struct{ secret []byte }

func NewVerifier(secret []byte) *Verifier { return &Verifier{secret: secret} }

func (v *Verifier) parse(header string) (*Claims, error) {
	raw, ok := strings.CutPrefix(header, "Bearer ")
	if !ok {
		return nil, errors.New("missing bearer token")
	}
	claims := &Claims{}
	_, err := jwt.ParseWithClaims(raw, claims, func(*jwt.Token) (any, error) {
		return v.secret, nil
	}, jwt.WithValidMethods([]string{"HS256"}), jwt.WithExpirationRequired())
	if err != nil {
		return nil, err
	}
	if claims.Subject == "" || claims.Tenant == "" {
		return nil, errors.New("incomplete claims")
	}
	return claims, nil
}
