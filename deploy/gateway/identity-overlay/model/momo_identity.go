package model

import (
	"context"
	"errors"
	"strings"

	"github.com/QuantumNous/new-api/common"
	"gorm.io/gorm"
)

var ErrMoMoIdentityConflict = errors.New("identity conflict")
var ErrMoMoIdentityRestricted = errors.New("identity requires native account security")
var ErrMoMoUsernameConflict = errors.New("username conflict")

const MoMoIdentitySet = "identity_set"
const MoMoUsernameSet = "username_set"

type MoMoIdentity struct {
	UserID   int
	Email    string
	Username string
}

type MoMoSetIdentityInput struct {
	OperationID string
	Username    string
	Email       string
	Password    string
	Purpose     string
	Fingerprint string
}

func MoMoReadIdentity(ctx context.Context, service, external string) (MoMoIdentity, error) {
	db := momoDB(ctx)
	wallet, err := momoWallet(db, service, external)
	if err != nil {
		return MoMoIdentity{}, err
	}
	var user User
	if err := db.Select("id", "email", "username", "role", "status").Where("id = ?", *wallet.UserID).First(&user).Error; err != nil {
		return MoMoIdentity{}, err
	}
	if err := momoIdentitySecurity(db, user); err != nil {
		return MoMoIdentity{}, err
	}
	return MoMoIdentity{UserID: user.Id, Email: NormalizeEmail(user.Email), Username: user.Username}, nil
}

func momoIdentitySecurity(db *gorm.DB, user User) error {
	if user.Role != common.RoleCommonUser || user.Status != common.UserStatusEnabled {
		return ErrMoMoIdentityRestricted
	}
	var factors int64
	if err := db.Model(&TwoFA{}).Where("user_id = ? AND is_enabled = ?", user.Id, true).Count(&factors).Error; err != nil {
		return err
	}
	if factors != 0 {
		return ErrMoMoIdentityRestricted
	}
	if err := db.Model(&PasskeyCredential{}).Where("user_id = ?", user.Id).Count(&factors).Error; err != nil {
		return err
	}
	if factors != 0 {
		return ErrMoMoIdentityRestricted
	}
	return nil
}

// MoMoSetIdentity accepts only a service-owned wallet after the platform has verified its owner's email.
// Native dashboard login remains responsible for password validation and additional verification.
func MoMoSetIdentity(ctx context.Context, service, external string, input MoMoSetIdentityInput) (MoMoIdentity, error) {
	var user User
	changed := false
	err := momoDB(ctx).Transaction(func(tx *gorm.DB) error {
		op, replay, err := momoClaimOperation(tx, service, external, input.OperationID, MoMoIdentitySet, input.Fingerprint)
		if err != nil {
			return err
		}
		wallet, err := momoWallet(lockForUpdate(tx), service, external)
		if err != nil {
			return err
		}
		if err := lockForUpdate(tx).Where("id = ?", *wallet.UserID).First(&user).Error; err != nil {
			return err
		}
		if err := momoIdentitySecurity(tx, user); err != nil {
			return err
		}
		if replay {
			if op.ResourceID != user.Id || NormalizeEmail(user.Email) != input.Email || (input.Purpose == "register" && user.Username != input.Username) {
				return ErrMoMoIdentityConflict
			}
			return nil
		}
		if (input.Purpose == "register" && user.Email != "") || (input.Purpose == "reset" && NormalizeEmail(user.Email) != input.Email) {
			return ErrMoMoIdentityConflict
		}
		if input.Purpose == "register" {
			if err := lockNormalizedEmail(tx, "momo-username:"+strings.ToLower(input.Username)); err != nil {
				return err
			}
		}
		return withNormalizedEmailLock(tx, input.Email, func(tx *gorm.DB) error {
			if err := ensureEmailAvailableWithTx(tx, input.Email, user.Id); err != nil {
				if errors.Is(err, ErrEmailAlreadyTaken) {
					return ErrMoMoIdentityConflict
				}
				return err
			}
			if input.Purpose == "register" {
				var conflicts int64
				username := strings.ToLower(input.Username)
				if err := tx.Unscoped().Model(&User{}).Where("id <> ? AND (LOWER(username) IN ? OR LOWER(email) = ?)", user.Id, []string{username, input.Email}, username).Count(&conflicts).Error; err != nil {
					return err
				}
				if conflicts != 0 {
					return ErrMoMoUsernameConflict
				}
			}
			hashed, err := common.HashAccountPassword(input.Password)
			if err != nil {
				return err
			}
			if _, err := IncrementUserAuthVersionWithTx(tx, user.Id); err != nil {
				return err
			}
			updates := map[string]any{"email": input.Email, "password": hashed}
			if input.Purpose == "register" {
				updates["username"], updates["display_name"] = input.Username, input.Username
			}
			if err := tx.Model(&User{}).Where("id = ?", user.Id).Updates(updates).Error; err != nil {
				return err
			}
			if err := momoCompleteOperation(tx, op, user.Id); err != nil {
				return err
			}
			user.Email = input.Email
			if input.Purpose == "register" {
				user.Username = input.Username
			}
			changed = true
			return nil
		})
	})
	if err != nil {
		return MoMoIdentity{}, err
	}
	if err := PublishUserAuthCache(user.Id); err != nil {
		return MoMoIdentity{}, err
	}
	if changed {
		if _, err := RevokeAllUserSessions(user.Id, "password_reset"); err != nil {
			return MoMoIdentity{}, err
		}
	}
	return MoMoIdentity{UserID: user.Id, Email: NormalizeEmail(user.Email), Username: user.Username}, nil
}

func MoMoSetUsername(ctx context.Context, service, external string, input MoMoSetIdentityInput) (MoMoIdentity, error) {
	var user User
	err := momoDB(ctx).Transaction(func(tx *gorm.DB) error {
		op, replay, err := momoClaimOperation(tx, service, external, input.OperationID, MoMoUsernameSet, input.Fingerprint)
		if err != nil {
			return err
		}
		wallet, err := momoWallet(lockForUpdate(tx), service, external)
		if err != nil {
			return err
		}
		if err := lockForUpdate(tx).Where("id = ?", *wallet.UserID).First(&user).Error; err != nil {
			return err
		}
		if err := momoIdentitySecurity(tx, user); err != nil {
			return err
		}
		if replay {
			if op.ResourceID != user.Id || user.Username != input.Username {
				return ErrMoMoIdentityConflict
			}
			return nil
		}
		username := strings.ToLower(input.Username)
		if err := lockNormalizedEmail(tx, "momo-username:"+username); err != nil {
			return err
		}
		var conflicts int64
		if err := tx.Unscoped().Model(&User{}).Where("id <> ? AND (LOWER(username) = ? OR LOWER(email) = ?)", user.Id, username, username).Count(&conflicts).Error; err != nil {
			return err
		}
		if conflicts != 0 {
			return ErrMoMoUsernameConflict
		}
		if user.Username != input.Username || user.DisplayName != input.Username {
			if err := tx.Model(&User{}).Where("id = ?", user.Id).Updates(map[string]any{"username": input.Username, "display_name": input.Username}).Error; err != nil {
				return err
			}
			user.Username, user.DisplayName = input.Username, input.Username
		}
		return momoCompleteOperation(tx, op, user.Id)
	})
	if err != nil {
		return MoMoIdentity{}, err
	}
	if err := PublishUserAuthCache(user.Id); err != nil {
		return MoMoIdentity{}, err
	}
	return MoMoIdentity{UserID: user.Id, Email: NormalizeEmail(user.Email), Username: user.Username}, nil
}
