"""Retain workspace bytes for independent grading; never archive the agent HOME."""
import hashlib
import json
import os
import posixpath
import stat
from pathlib import Path
import tarfile


def retain(workspace, destination):
    workspace = Path(workspace).resolve()
    if not workspace.is_dir():
        raise ValueError('Workspace directory is missing')
    destination = Path(destination).resolve()
    if destination.is_relative_to(workspace):
        raise ValueError('Evidence must be outside the workspace')
    destination.mkdir(parents=True, exist_ok=False)
    manifest = {}
    links = {}
    directories = []
    sockets = []
    with tarfile.open(destination / 'workspace.tar', 'w') as archive:
        for path in sorted(workspace.rglob('*')):
            relative = path.relative_to(workspace).as_posix()
            if path.is_symlink():
                target = os.readlink(path)
                if Path(target).is_absolute() or not path.resolve().is_relative_to(workspace):
                    raise ValueError('Workspace link escapes the workspace or is absolute')
                links[relative] = target
                archive.add(path, arcname=relative, recursive=False)
                continue
            if path.is_dir():
                directories.append(relative)
                archive.add(path, arcname=relative, recursive=False)
            elif path.is_file():
                manifest[relative] = hashlib.sha256(path.read_bytes()).hexdigest()
                info = archive.gettarinfo(str(path), arcname=relative)
                # Materialize hard-linked files; do not create implicit link members.
                info.type = tarfile.REGTYPE
                info.linkname = ''
                info.size = path.stat().st_size
                with path.open('rb') as stream:
                    archive.addfile(info, stream)
            elif stat.S_ISSOCK(path.lstat().st_mode):
                # A daemon's socket (codegraph leaves .codegraph/daemon.sock) has no
                # bytes to grade and cannot be archived; it is recorded by path only.
                sockets.append(relative)
            else:
                raise ValueError('Workspace special file requires explicit handling')
    digest = hashlib.sha256((destination / 'workspace.tar').read_bytes()).hexdigest()
    result = {'archiveSha256': digest, 'files': manifest, 'links': links, 'directories': sorted(directories),
              'sockets': sockets}
    (destination / 'workspace.json').write_text(json.dumps(result, indent=2) + '\n')
    return result


def verify_archive(destination):
    destination = Path(destination)
    receipt = json.loads((destination / 'workspace.json').read_text())
    archive = destination / 'workspace.tar'
    if hashlib.sha256(archive.read_bytes()).hexdigest() != receipt['archiveSha256']:
        raise ValueError('Workspace archive hash changed')
    observed = {}
    links = {}
    directories = set()
    members = set()
    with tarfile.open(archive) as package:
        for member in package.getmembers():
            path = Path(member.name)
            if path.is_absolute() or '..' in path.parts or member.name in members:
                raise ValueError('Unsafe or duplicate workspace member')
            members.add(member.name)
            if member.isdir():
                directories.add(member.name)
            elif member.issym():
                links[member.name] = member.linkname
            elif member.isfile():
                observed[member.name] = hashlib.sha256(package.extractfile(member).read()).hexdigest()
            else:
                raise ValueError('Unsupported workspace member')
    def resolve(name, seen=()):
        normalized = posixpath.normpath(name)
        if normalized.startswith('/') or normalized == '..' or normalized.startswith('../'):
            raise ValueError('Workspace link escapes archive')
        parts = normalized.split('/')
        for end in range(1, len(parts) + 1):
            prefix = '/'.join(parts[:end])
            if prefix in links:
                if prefix in seen:
                    raise ValueError('Cyclic archive link')
                target = links[prefix]
                if target.startswith('/'):
                    raise ValueError('Absolute archive link')
                return resolve(posixpath.join(posixpath.dirname(prefix), target, *parts[end:]), seen + (prefix,))
        return normalized
    for name in links:
        resolve(name)
    for name in members:
        parents = name.split('/')[:-1]
        if any('/'.join(parents[:end]) in links for end in range(1, len(parents) + 1)):
            raise ValueError('Archive member beneath a symlink')
    if (observed != receipt['files'] or links != receipt.get('links', {})
            or sorted(directories) != receipt.get('directories', [])):
        raise ValueError('Workspace contents do not match manifest')
    return receipt


def restore(destination, workspace):
    """Verify a retained archive and restore it into a new directory for grading."""
    receipt = verify_archive(destination)
    workspace = Path(workspace)
    workspace.mkdir()
    with tarfile.open(Path(destination) / 'workspace.tar') as package:
        links = []
        directories = []
        for member in package.getmembers():
            relative = Path(member.name)
            if relative.is_absolute() or '..' in relative.parts:
                raise ValueError('Unsafe retained member')
            target = workspace / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if member.isdir():
                target.mkdir(exist_ok=True)
                directories.append((target, member.mode))
            elif member.issym():
                links.append((target, member.linkname))
            elif member.isfile():
                target.write_bytes(package.extractfile(member).read())
                target.chmod(member.mode & 0o777)
            else:
                raise ValueError('Unsupported retained member')
        for target, linkname in links:
            target.symlink_to(linkname)
        # Restrictive permissions may only be applied after restoring all descendants.
        for target, mode in sorted(directories, key=lambda item: len(item[0].parts), reverse=True):
            target.chmod(mode & 0o777)
    return receipt
