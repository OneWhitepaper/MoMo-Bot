package router

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/controller"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMoMoManagedIdentity(t *testing.T) {
	t.Setenv("SQL_DSN", os.Getenv("MOMO_TEST_SQL_DSN"))
	t.Setenv("LOG_SQL_DSN", "")
	previousDB, previousLogDB, previousMaster := model.DB, model.LOG_DB, common.IsMasterNode
	previousPath, previousRedis := common.SQLitePath, common.RedisEnabled
	previousMainType, previousLogType := common.MainDatabaseType(), common.LogDatabaseType()
	previousLogin, previousEncryption := common.PasswordLoginEnabled, common.PasswordLoginEncryptionEnabled
	common.SQLitePath = filepath.Join(t.TempDir(), "identity.sqlite") + "?_pragma=busy_timeout(30000)&_pragma=journal_mode(WAL)&_txlock=immediate"
	common.IsMasterNode, common.RedisEnabled = true, false
	common.PasswordLoginEnabled, common.PasswordLoginEncryptionEnabled = true, false
	t.Cleanup(func() {
		_ = model.CloseDB()
		model.DB, model.LOG_DB, common.IsMasterNode = previousDB, previousLogDB, previousMaster
		common.SQLitePath, common.RedisEnabled = previousPath, previousRedis
		common.SetDatabaseTypes(previousMainType, previousLogType)
		common.PasswordLoginEnabled, common.PasswordLoginEncryptionEnabled = previousLogin, previousEncryption
	})
	require.NoError(t, i18n.Init())
	require.NoError(t, model.InitDB())
	require.NoError(t, model.InitLogDB())
	require.NoError(t, model.MigrateMoMoManagement())
	for key, value := range map[string]string{
		"MOMO_MANAGEMENT_LISTEN": "127.0.0.1:1", "MOMO_MANAGEMENT_SERVICE_ID": "platform",
		"MOMO_MANAGEMENT_CREDENTIAL": momoTestCredential, "MOMO_MANAGEMENT_DELIVERY_KEY": momoTestEncryption,
		"MOMO_MANAGEMENT_SCOPES": "accounts:write,identity:read,identity:write", "MOMO_MANAGEMENT_TLS_CERT_FILE": "", "MOMO_MANAGEMENT_TLS_KEY_FILE": "",
	} {
		t.Setenv(key, value)
	}
	cfg, err := LoadMoMoManagementConfig()
	require.NoError(t, err)
	handler := cfg.Server().Handler
	identityCall := func(account, operation, username, email, password, purpose string, want int) map[string]any {
		t.Helper()
		payload := map[string]string{"operation_id": operation, "purpose": purpose}
		if username != "" {
			payload["username"] = username
		}
		if email != "" {
			payload["email"] = email
		}
		if password != "" {
			payload["password"] = password
		}
		body, err := common.Marshal(payload)
		require.NoError(t, err)
		request := httptest.NewRequest(http.MethodPut, momoTestBase+"/accounts/"+account+"/identity", bytes.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+momoTestCredential)
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		return momoObject(t, response, want)
	}
	createWallet := func(account string) int {
		t.Helper()
		obj := momoCall(t, handler, http.MethodPost, "/accounts", `{"operation_id":"wallet-`+account+`","external_account_id":"`+account+`"}`, momoTestCredential, http.StatusOK)
		id, err := strconv.Atoi(obj["wallet_id"].(string))
		require.NoError(t, err)
		return id
	}
	readUser := func(id int) model.User {
		t.Helper()
		var user model.User
		require.NoError(t, model.DB.First(&user, id).Error)
		return user
	}
	gin.SetMode(gin.TestMode)
	native := gin.New()
	native.POST("/api/user/login", controller.Login)
	login := func(email, password string, success bool) map[string]any {
		t.Helper()
		body, err := common.Marshal(map[string]string{"username": email, "password": password})
		require.NoError(t, err)
		request := httptest.NewRequest(http.MethodPost, "/api/user/login", bytes.NewReader(body))
		request.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		native.ServeHTTP(response, request)
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
		var obj map[string]any
		require.NoError(t, common.Unmarshal(response.Body.Bytes(), &obj))
		require.Equal(t, success, obj["success"], response.Body.String())
		return obj
	}

	id := createWallet("personal")
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", id).Updates(map[string]any{"quota": 9123, "used_quota": 77, "group": "identity-group"}).Error)
	token := model.Token{UserId: id, Key: "identity-fixture-api-key", Name: "existing-key", Status: common.TokenStatusEnabled, RemainQuota: 321, Group: "identity-group"}
	require.NoError(t, model.DB.Create(&token).Error)
	assert.Empty(t, momoCall(t, handler, http.MethodGet, "/accounts/personal/identity", "", momoTestCredential, http.StatusOK)["email"])
	before := readUser(id)
	registered := identityCall("personal", "register-personal", " Owner_One ", " OWNER@EXAMPLE.TEST ", "fixture-password-one", "register", http.StatusOK)
	assert.Equal(t, strconv.Itoa(id), registered["wallet_id"])
	assert.Equal(t, "owner@example.test", registered["email"])
	assert.Equal(t, "Owner_One", registered["username"])
	assert.Equal(t, "Owner_One", momoCall(t, handler, http.MethodGet, "/accounts/personal/identity", "", momoTestCredential, http.StatusOK)["username"])
	assert.Equal(t, "owner@example.test", momoCall(t, handler, http.MethodGet, "/accounts/personal/identity", "", momoTestCredential, http.StatusOK)["email"])
	user := readUser(id)
	assert.Equal(t, "Owner_One", user.Username)
	assert.Equal(t, "Owner_One", user.DisplayName)
	assert.Equal(t, before.Quota, user.Quota)
	assert.Equal(t, before.UsedQuota, user.UsedQuota)
	assert.Equal(t, before.Group, user.Group)
	assert.Greater(t, user.AuthVersion, before.AuthVersion)
	assert.NotEqual(t, "fixture-password-one", user.Password)
	var savedToken model.Token
	require.NoError(t, model.DB.First(&savedToken, token.Id).Error)
	assert.Equal(t, token, savedToken)
	assert.Equal(t, registered, identityCall("personal", "register-personal", "Owner_One", "owner@example.test", "fixture-password-one", "register", http.StatusOK))
	assert.Equal(t, user.AuthVersion, readUser(id).AuthVersion)
	conflict := identityCall("personal", "register-personal", "Owner_One", "owner@example.test", "different-password", "register", http.StatusConflict)
	assert.Equal(t, "operation_conflict", conflict["error"].(map[string]any)["code"])
	identityCall("personal", "register-again", "Owner_One", "owner@example.test", "fixture-password-one", "register", http.StatusConflict)
	changedUsername := identityCall("personal", "register-personal", "Owner_Two", "owner@example.test", "fixture-password-one", "register", http.StatusConflict)
	assert.Equal(t, "operation_conflict", changedUsername["error"].(map[string]any)["code"])

	nativeLogin := login("owner@example.test", "fixture-password-one", true)
	data := nativeLogin["data"].(map[string]any)
	assert.Equal(t, float64(id), data["user"].(map[string]any)["id"])
	assert.NotEmpty(t, data["access_token"])
	oldSID := data["session"].(map[string]any)["sid"].(string)
	usernameLogin := login("Owner_One", "fixture-password-one", true)
	assert.Equal(t, float64(id), usernameLogin["data"].(map[string]any)["user"].(map[string]any)["id"])
	rejectedReset := identityCall("personal", "reset-username", "Owner_Two", "owner@example.test", "fixture-password-two", "reset", http.StatusBadRequest)
	assert.Equal(t, "invalid_username", rejectedReset["error"].(map[string]any)["code"])
	identityCall("personal", "reset-wrong-email", "", "someone@example.test", "fixture-password-two", "reset", http.StatusConflict)
	reset := identityCall("personal", "reset-personal", "", "owner@example.test", "fixture-password-two", "reset", http.StatusOK)
	assert.Equal(t, "Owner_One", reset["username"])
	assert.Equal(t, "Owner_One", readUser(id).Username)
	assert.Equal(t, "Owner_One", readUser(id).DisplayName)
	resetVersion := readUser(id).AuthVersion
	var resetOperation model.MoMoOperation
	require.NoError(t, model.DB.Where("operation_id = ?", "reset-personal").First(&resetOperation).Error)
	require.NoError(t, model.DB.Model(&resetOperation).Update("fingerprint", "c475f05571309616e448d5e0e5bf39d1787f07d7786a940a373e9287ceadb5a2").Error)
	identityCall("personal", "reset-personal", "", "owner@example.test", "fixture-password-two", "reset", http.StatusOK)
	assert.Equal(t, resetVersion, readUser(id).AuthVersion)
	identityCall("personal", "reset-personal", "", "owner@example.test", "fixture-password-three", "reset", http.StatusConflict)
	login("owner@example.test", "fixture-password-one", false)
	currentLogin := login("owner@example.test", "fixture-password-two", true)
	currentSID := currentLogin["data"].(map[string]any)["session"].(map[string]any)["sid"].(string)
	oldSession, err := model.GetUserSessionBySID(oldSID)
	require.NoError(t, err)
	assert.Equal(t, model.UserSessionStatusRevoked, oldSession.Status)
	beforeRename := readUser(id)
	var beforeRenameToken model.Token
	require.NoError(t, model.DB.First(&beforeRenameToken, token.Id).Error)
	renamed := identityCall("personal", "rename-personal", "Repaired_Name", "", "", "rename", http.StatusOK)
	assert.Equal(t, strconv.Itoa(id), renamed["wallet_id"])
	assert.Equal(t, "owner@example.test", renamed["email"])
	assert.Equal(t, "Repaired_Name", renamed["username"])
	afterRename := readUser(id)
	assert.Equal(t, beforeRename.Id, afterRename.Id)
	assert.Equal(t, beforeRename.Email, afterRename.Email)
	assert.Equal(t, beforeRename.Password, afterRename.Password)
	assert.Equal(t, beforeRename.Quota, afterRename.Quota)
	assert.Equal(t, beforeRename.UsedQuota, afterRename.UsedQuota)
	assert.Equal(t, beforeRename.Group, afterRename.Group)
	assert.Equal(t, beforeRename.AuthVersion, afterRename.AuthVersion)
	assert.Equal(t, "Repaired_Name", afterRename.Username)
	assert.Equal(t, "Repaired_Name", afterRename.DisplayName)
	assert.Equal(t, renamed, identityCall("personal", "rename-personal", "Repaired_Name", "", "", "rename", http.StatusOK))
	assert.Equal(t, "operation_conflict", identityCall("personal", "rename-personal", "Other_Name", "", "", "rename", http.StatusConflict)["error"].(map[string]any)["code"])
	currentSession, err := model.GetUserSessionBySID(currentSID)
	require.NoError(t, err)
	assert.Equal(t, model.UserSessionStatusActive, currentSession.Status)
	assert.True(t, login("owner@example.test", "fixture-password-two", true)["success"].(bool))
	assert.Equal(t, float64(id), login("Repaired_Name", "fixture-password-two", true)["data"].(map[string]any)["user"].(map[string]any)["id"])
	var afterRenameToken model.Token
	require.NoError(t, model.DB.First(&afterRenameToken, token.Id).Error)
	assert.Equal(t, beforeRenameToken, afterRenameToken)
	assert.Equal(t, renamed["username"], momoCall(t, handler, http.MethodGet, "/accounts/personal/identity", "", momoTestCredential, http.StatusOK)["username"])
	identityCall("personal", "rename-email-denied", "Different_Name", "different@example.test", "", "rename", http.StatusBadRequest)
	identityCall("personal", "rename-password-denied", "Different_Name", "", "different-password", "rename", http.StatusBadRequest)
	assert.Equal(t, afterRename, readUser(id))

	duplicateID := createWallet("duplicate")
	identityCall("duplicate", "duplicate-email", "Different_Name", "owner@example.test", "fixture-password-two", "register", http.StatusConflict)
	assert.Empty(t, momoCall(t, handler, http.MethodGet, "/accounts/duplicate/identity", "", momoTestCredential, http.StatusOK)["email"])
	duplicateBefore := readUser(duplicateID)
	duplicateUsername := identityCall("duplicate", "duplicate-username", "repaired_name", "other@example.test", "fixture-password-two", "register", http.StatusConflict)
	assert.Equal(t, "username_conflict", duplicateUsername["error"].(map[string]any)["code"])
	assert.Equal(t, duplicateBefore, readUser(duplicateID))
	aliasID := createWallet("email-alias")
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", aliasID).Update("username", "ALIAS@EXAMPLE.TEST").Error)
	aliasConflict := identityCall("duplicate", "duplicate-email-alias", "Available_Name", "alias@example.test", "fixture-password-two", "register", http.StatusConflict)
	assert.Equal(t, "username_conflict", aliasConflict["error"].(map[string]any)["code"])
	assert.Equal(t, duplicateBefore, readUser(duplicateID))
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", aliasID).Update("email", "LEGACY_NAME").Error)
	usernameAliasConflict := identityCall("duplicate", "duplicate-username-alias", "Legacy_Name", "available@example.test", "fixture-password-two", "register", http.StatusConflict)
	assert.Equal(t, "username_conflict", usernameAliasConflict["error"].(map[string]any)["code"])
	assert.Equal(t, duplicateBefore, readUser(duplicateID))
	duplicateRename := identityCall("duplicate", "rename-duplicate-username", "repaired_name", "", "", "rename", http.StatusConflict)
	assert.Equal(t, "username_conflict", duplicateRename["error"].(map[string]any)["code"])
	legacyEmailID := createWallet("legacy-email-alias")
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", legacyEmailID).Update("email", "LEGACY_NAME").Error)
	legacyEmailConflict := identityCall("duplicate", "rename-duplicate-email-alias", "legacy_name", "", "", "rename", http.StatusConflict)
	assert.Equal(t, "username_conflict", legacyEmailConflict["error"].(map[string]any)["code"])
	assert.Equal(t, duplicateBefore, readUser(duplicateID))
	for index, username := range []string{"", "ab", "_abc", "name-with-dash", "name@example.test", "猫咪名字", strings.Repeat("a", 21)} {
		response := identityCall("duplicate", "invalid-username-"+strconv.Itoa(index), username, "valid@example.test", "fixture-password-two", "register", http.StatusBadRequest)
		assert.Equal(t, "invalid_username", response["error"].(map[string]any)["code"])
		assert.Equal(t, duplicateBefore, readUser(duplicateID))
	}
	for index, username := range []string{"3ab", "Mixed_Case_Name_1234"} {
		account := "username-boundary-" + strconv.Itoa(index)
		createWallet(account)
		response := identityCall(account, "register-"+account, username, account+"@example.test", "fixture-password", "register", http.StatusOK)
		assert.Equal(t, username, response["username"])
	}
	replayID := createWallet("replay-username")
	identityCall("replay-username", "register-replay-username", "Replay_One", "replay@example.test", "fixture-password", "register", http.StatusOK)
	require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", replayID).Update("username", "Changed_Name").Error)
	changedReplay := identityCall("replay-username", "register-replay-username", "Replay_One", "replay@example.test", "fixture-password", "register", http.StatusConflict)
	assert.Equal(t, "identity_conflict", changedReplay["error"].(map[string]any)["code"])
	unicodeID := createWallet("unicode")
	unicodeBefore := readUser(unicodeID)
	identityCall("unicode", "short-unicode-password", "Unicode_Password", "unicode@example.test", "短密码", "register", http.StatusBadRequest)
	assert.Equal(t, unicodeBefore, readUser(unicodeID))
	identityCall("unicode", "register-unicode", "Unicode_Password", "unicode@example.test", "紫色毛绒猫咪密码", "register", http.StatusOK)
	unicodeLogin := login("unicode@example.test", "紫色毛绒猫咪密码", true)
	assert.Equal(t, float64(unicodeID), unicodeLogin["data"].(map[string]any)["user"].(map[string]any)["id"])
	for _, restriction := range []string{"admin", "disabled", "totp", "passkey"} {
		t.Run(restriction, func(t *testing.T) {
			userID := createWallet(restriction)
			switch restriction {
			case "admin":
				require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", userID).Update("role", common.RoleAdminUser).Error)
			case "disabled":
				require.NoError(t, model.DB.Model(&model.User{}).Where("id = ?", userID).Update("status", common.UserStatusDisabled).Error)
			case "totp":
				require.NoError(t, model.DB.Create(&model.TwoFA{UserId: userID, IsEnabled: true, Secret: "fixture"}).Error)
			case "passkey":
				require.NoError(t, model.DB.Create(&model.PasskeyCredential{UserID: userID, CredentialID: "fixture", PublicKey: "fixture"}).Error)
			}
			response := identityCall(restriction, "register-"+restriction, restriction, restriction+"@example.test", "fixture-password", "register", http.StatusForbidden)
			assert.Equal(t, "identity_restricted", response["error"].(map[string]any)["code"])
			readResponse := momoCall(t, handler, http.MethodGet, "/accounts/"+restriction+"/identity", "", momoTestCredential, http.StatusForbidden)
			assert.Equal(t, "identity_restricted", readResponse["error"].(map[string]any)["code"])
			renameResponse := identityCall(restriction, "rename-"+restriction, "Secure_Name", "", "", "rename", http.StatusForbidden)
			assert.Equal(t, "identity_restricted", renameResponse["error"].(map[string]any)["code"])
		})
	}
	for index, invalid := range []struct{ email, password, purpose string }{
		{"invalid", "fixture-password", "register"},
		{"valid@example.test", "short", "register"},
		{"valid@example.test", strings.Repeat("a", 73), "register"},
		{"valid@example.test", strings.Repeat("猫", 25), "register"},
		{"valid@example.test", "fixture-password", "unknown"},
	} {
		identityCall("duplicate", "invalid-"+strconv.Itoa(index), "Different_Name", invalid.email, invalid.password, invalid.purpose, http.StatusBadRequest)
	}
	for index, username := range []string{"", "ab", "_abc", "name-with-dash", "name@example.test", "猫咪名字", strings.Repeat("a", 21)} {
		response := identityCall("duplicate", "invalid-rename-"+strconv.Itoa(index), username, "", "", "rename", http.StatusBadRequest)
		assert.Equal(t, "invalid_username", response["error"].(map[string]any)["code"])
	}
	momoCall(t, handler, http.MethodGet, "/accounts/personal/identity", "", "invalid", http.StatusUnauthorized)
	t.Setenv("MOMO_MANAGEMENT_SCOPES", "accounts:read")
	scoped, err := LoadMoMoManagementConfig()
	require.NoError(t, err)
	momoCall(t, scoped.Server().Handler, http.MethodGet, "/accounts/personal/identity", "", momoTestCredential, http.StatusForbidden)
	var operation model.MoMoOperation
	require.NoError(t, model.DB.Where("operation_id = ?", "register-personal").First(&operation).Error)
	assert.Len(t, operation.Fingerprint, 64)
	assert.NotContains(t, operation.Fingerprint, "fixture-password")
	var renameOperation model.MoMoOperation
	require.NoError(t, model.DB.Where("operation_id = ?", "rename-personal").First(&renameOperation).Error)
	assert.Len(t, renameOperation.Fingerprint, 64)
	assert.NotContains(t, renameOperation.Fingerprint, "Repaired_Name")
}
