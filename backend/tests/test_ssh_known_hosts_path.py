"""The path of `known_hosts` when the data root contains a space.

ssh interprets the value of `UserKnownHostsFile` as a list of files separated by spaces. A data
root such as `~/Library/CloudStorage/OneDrive-.../University of X/...` (macOS) or
`C:/Users/First Last/...` (Windows) was therefore broken into several non-existent names, and
ssh refused the connection with

    No ED25519 host key is known for [host]:port
    and you have requested strict checking.

though the right `known_hosts` was on the disk.
"""
from __future__ import annotations

import shlex
from pathlib import Path

import conftest  # noqa: F401

from app import config
from app.services import cloud_manager


_ROOT_WITH_SPACES = Path("/Users/tizio/OneDrive-ateneo/University of X/Tabularium/data/known_hosts")


def test_known_hosts_option_survives_a_path_with_spaces(monkeypatch):
    """The value must stay **a single** file in ssh's eyes."""
    monkeypatch.setattr(config, "SSH_KNOWN_HOSTS", _ROOT_WITH_SPACES)
    option = cloud_manager._known_hosts_option()

    assert option.startswith("UserKnownHostsFile=")
    value = option.split("=", 1)[1]
    # ssh splits the value as a shell would: after the split a single path must remain,
    # otherwise it looks for files that do not exist.
    assert shlex.split(value) == [str(_ROOT_WITH_SPACES)]


def test_ssh_args_carry_the_quoted_known_hosts(monkeypatch):
    """The connection's real arguments carry the whole path."""
    monkeypatch.setattr(config, "SSH_KNOWN_HOSTS", _ROOT_WITH_SPACES)
    args = cloud_manager._ssh_base_args("ssh9.example.com", 37068, "root")

    opts = [a for a in args if a.startswith("UserKnownHostsFile=")]
    assert len(opts) == 1
    assert shlex.split(opts[0].split("=", 1)[1]) == [str(_ROOT_WITH_SPACES)]


def test_an_ssh_target_cannot_be_read_as_an_option():
    import pytest

    from app.services.training_executor import SshExecutor

    for kwargs in ({"host": "h", "user": "-oProxyCommand=touch"}, {"host": "-oProxyCommand=x"}):
        with pytest.raises(ValueError):
            SshExecutor(**kwargs)._target()
