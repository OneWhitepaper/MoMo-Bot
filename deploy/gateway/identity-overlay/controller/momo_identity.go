package controller

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
)

type momoIdentityRequest struct {
	OperationID string  `json:"operation_id"`
	Username    *string `json:"username"`
	Email       string  `json:"email"`
	Password    string  `json:"password"`
	Purpose     string  `json:"purpose"`
}

type momoIdentityResponse struct {
	ExternalAccountID string `json:"external_account_id"`
	WalletID          string `json:"wallet_id"`
	Email             string `json:"email"`
	Username          string `json:"username"`
}

var momoIdentityUsername = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_]{2,19}$`)

func (h MoMoManagement) Identity(w http.ResponseWriter, r *http.Request) {
	external := r.PathValue("account")
	identity, err := model.MoMoReadIdentity(r.Context(), h.ServiceID, external)
	momoIdentityResult(w, external, identity, err)
}

func (h MoMoManagement) SetIdentity(w http.ResponseWriter, r *http.Request) {
	var input momoIdentityRequest
	if !momoJSONRequest(w, r, &input, "operation_id", "username", "email", "password", "purpose") {
		return
	}
	username := ""
	if input.Username != nil {
		username = strings.TrimSpace(*input.Username)
	}
	if (input.Purpose == "register" && !momoIdentityUsername.MatchString(username)) ||
		(input.Purpose == "reset" && input.Username != nil) ||
		(input.Purpose == "rename" && !momoIdentityUsername.MatchString(username)) {
		MoMoManagementError(w, http.StatusBadRequest, "invalid_username")
		return
	}
	input.Email = model.NormalizeEmail(input.Email)
	validCredentials := len(input.Email) <= 50 && common.Validate.Var(input.Email, "required,email") == nil && common.ValidateNewAccountPassword(input.Password) == nil && len(input.Password) <= 72
	validPurpose := (input.Purpose == "register" || input.Purpose == "reset") && validCredentials ||
		input.Purpose == "rename" && input.Email == "" && input.Password == ""
	if !ValidMoMoManagementID(input.OperationID) || !validPurpose {
		MoMoManagementError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if h.IdentityFingerprintKey == ([32]byte{}) {
		MoMoManagementError(w, http.StatusServiceUnavailable, "unavailable")
		return
	}
	external := r.PathValue("account")
	fields := []string{external}
	if input.Purpose == "register" || input.Purpose == "rename" {
		fields = append(fields, username)
	}
	if input.Purpose == "rename" {
		fields = append(fields, "momo-identity-rename-v1", input.Purpose)
	} else {
		fields = append(fields, input.Email, input.Password, input.Purpose)
	}
	encoded, err := common.Marshal(fields)
	if err != nil {
		MoMoManagementError(w, http.StatusBadRequest, "invalid_request")
		return
	}
	fingerprint := hmac.New(sha256.New, h.IdentityFingerprintKey[:])
	_, _ = fingerprint.Write(encoded)
	clear(encoded)
	setIdentity := model.MoMoSetIdentity
	if input.Purpose == "rename" {
		setIdentity = model.MoMoSetUsername
	}
	identity, err := setIdentity(r.Context(), h.ServiceID, external, model.MoMoSetIdentityInput{
		OperationID: input.OperationID, Username: username, Email: input.Email, Password: input.Password, Purpose: input.Purpose,
		Fingerprint: hex.EncodeToString(fingerprint.Sum(nil)),
	})
	input.Password = ""
	momoIdentityResult(w, external, identity, err)
}

func momoIdentityResult(w http.ResponseWriter, external string, identity model.MoMoIdentity, err error) {
	if err != nil {
		switch {
		case errors.Is(err, model.ErrMoMoUsernameConflict):
			MoMoManagementError(w, http.StatusConflict, "username_conflict")
		case errors.Is(err, model.ErrMoMoIdentityConflict):
			MoMoManagementError(w, http.StatusConflict, "identity_conflict")
		case errors.Is(err, model.ErrMoMoIdentityRestricted):
			MoMoManagementError(w, http.StatusForbidden, "identity_restricted")
		default:
			momoModelError(w, err)
		}
		return
	}
	momoRespond(w, http.StatusOK, momoIdentityResponse{ExternalAccountID: external, WalletID: strconv.Itoa(identity.UserID), Email: identity.Email, Username: identity.Username})
}
