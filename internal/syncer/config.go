package syncer

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

type Config struct {
	URL    string `json:"url"`
	Device string `json:"device"`
	Token  string `json:"token,omitempty"`
	OAuth  *OAuth `json:"oauth,omitempty"`
}

func LoadConfig(dir string) (Config, error) {
	var config Config
	data, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if errors.Is(err, os.ErrNotExist) {
		return config, nil
	}
	if err != nil {
		return config, err
	}
	err = json.Unmarshal(data, &config)
	return config, err
}

func (c Config) Save(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".config-*")
	if err != nil {
		return err
	}
	name := file.Name()
	defer func() { _ = os.Remove(name) }()
	if _, err = file.Write(append(data, '\n')); err != nil {
		_ = file.Close()
		return err
	}
	if err = file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err = file.Close(); err != nil {
		return err
	}
	return os.Rename(name, filepath.Join(dir, "config.json"))
}

// Serialize refreshes with interactive configuration writes. The sync lock
// alone does not protect search and show against refresh token rotation.
func withConfigLock(dir string, fn func() error) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	lock, err := os.OpenFile(filepath.Join(dir, "config.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer func() { _ = lock.Close() }()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX); err != nil {
		return err
	}
	return fn()
}

func (c *Client) SaveLogin(device string) error {
	return withConfigLock(c.dir, func() error {
		return Config{URL: c.Base, Device: device, OAuth: c.oauth}.Save(c.dir)
	})
}
