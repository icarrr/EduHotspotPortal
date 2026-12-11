// No inline handlers or <script> blocks in views (SR-03): values come from data-* attributes, read as text.
document.addEventListener('click', function(e) {
    const confirmEl = e.target.closest('[data-confirm]');
    if (confirmEl && !confirm(confirmEl.dataset.confirm)) {
        e.preventDefault();
        return;
    }
    if (e.target.closest('[data-reload]')) location.reload();
    if (e.target.closest('.mobile-toggle')) document.getElementById('sidebar').classList.toggle('active');
});

document.addEventListener('DOMContentLoaded', function() {
    // Settings: test router connection
    document.querySelectorAll('.btn-test-connection').forEach(function(btn) {
        btn.addEventListener('click', function() {
            fetch(this.dataset.url)
                .then(r => r.json())
                .then(data => alert(data.success ? 'Connection successful!' : 'Connection failed: ' + data.message))
                .catch(err => alert('Connection test failed: ' + err));
        });
    });

    // Settings: edit role-profile mapping
    document.querySelectorAll('.btn-edit-mapping').forEach(function(btn) {
        btn.addEventListener('click', function() {
            const modal = document.getElementById('addRoleProfileModal');
            modal.querySelector('[name="id"]').value = this.dataset.id;
            modal.querySelector('[name="role"]').value = this.dataset.role;
            modal.querySelector('[name="profile_name"]').value = this.dataset.profileName;
            modal.querySelector('[name="description"]').value = this.dataset.description;
            bootstrap.Modal.getOrCreateInstance(modal).show();
        });
    });

    // Import results: copy password
    document.querySelectorAll('.btn-copy-password').forEach(function(btn) {
        btn.addEventListener('click', function() {
            navigator.clipboard.writeText(btn.dataset.password).then(function() {
                const originalHTML = btn.innerHTML;
                btn.innerHTML = '<i class="ti ti-check me-1"></i>Copied!';
                btn.classList.replace('btn-outline-info', 'btn-success');
                setTimeout(() => {
                    btn.innerHTML = originalHTML;
                    btn.classList.replace('btn-success', 'btn-outline-info');
                }, 2000);
            }).catch(function(err) {
                alert('Failed to copy password: ' + err);
            });
        });
    });

    // Users list / edit: reset password modal
    const resetForm = document.getElementById('reset-password-form');
    if (resetForm) {
        const usernameDisplay = document.getElementById('reset-username-display');
        const passwordInput = document.getElementById('reset-password-input');
        const generatedInput = document.getElementById('generated-password');
        const manualInput = document.getElementById('manual-password');
        const submitBtn = document.getElementById('btn-reset-generate');
        let currentUsername = '';

        function fetchGenerated() {
            fetch('/users/reset-password/' + encodeURIComponent(currentUsername))
                .then(r => r.json())
                .then(data => {
                    generatedInput.value = data.password;
                    submitBtn.textContent = 'Apply ' + data.password;
                })
                .catch(() => { generatedInput.value = 'Error'; });
        }

        document.querySelectorAll('.btn-reset-pwd').forEach(function(btn) {
            btn.addEventListener('click', function() {
                currentUsername = this.dataset.username;
                usernameDisplay.textContent = currentUsername;
                resetForm.action = '/users/reset-password/' + encodeURIComponent(currentUsername);
                manualInput.value = '';
                fetchGenerated();
                bootstrap.Modal.getOrCreateInstance(document.getElementById('resetPasswordModal')).show();
            });
        });

        document.getElementById('btn-generate').addEventListener('click', fetchGenerated);

        document.getElementById('btn-apply-manual').addEventListener('click', function() {
            const val = manualInput.value.trim();
            if (val.length < 3) { alert('Password must be at least 3 characters'); return; }
            passwordInput.value = val;
            submitBtn.textContent = 'Apply ' + val;
            submitBtn.click();
        });

        manualInput.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') {
                e.preventDefault();
                document.getElementById('btn-apply-manual').click();
            }
        });
    }

    // Password toggle
    document.querySelectorAll('.toggle-password').forEach(function(btn) {
        btn.addEventListener('click', async function() {
            const mask = this.parentElement.querySelector('.password-mask');
            const isShowing = mask.dataset.showing === 'true';

            if (isShowing) {
                mask.textContent = '••••••••';
                mask.dataset.showing = 'false';
                this.querySelector('i').classList.remove('ti-eye-off');
                this.querySelector('i').classList.add('ti-eye');
            } else {
                // Fetched per click (admin only, no-store) instead of shipping every password in the page.
                let password = '';
                try {
                    const res = await fetch(this.dataset.url, { credentials: 'same-origin' });
                    if (res.ok) password = (await res.json()).password;
                } catch (e) { /* shown as N/A */ }
                mask.textContent = password || 'N/A';
                mask.dataset.showing = 'true';
                this.querySelector('i').classList.remove('ti-eye');
                this.querySelector('i').classList.add('ti-eye-off');
            }
        });
    });

    // Bulk delete checkboxes
    const selectAll = document.getElementById('select-all');
    const checkboxes = document.querySelectorAll('.user-checkbox');
    const deleteBtn = document.getElementById('bulk-delete-btn');
    const countSpan = document.getElementById('selected-count');
    const bulkForm = document.getElementById('bulk-delete-form');

    if (selectAll && checkboxes.length > 0) {
        selectAll.addEventListener('change', function() {
            checkboxes.forEach(cb => cb.checked = this.checked);
            updateSelectedCount();
        });

        checkboxes.forEach(cb => {
            cb.addEventListener('change', updateSelectedCount);
        });
    }

    function updateSelectedCount() {
        const count = document.querySelectorAll('.user-checkbox:checked').length;
        if (countSpan) countSpan.textContent = count;
        if (deleteBtn) deleteBtn.disabled = count === 0;

        // Update hidden inputs in form
        document.querySelectorAll('#bulk-delete-form input[name="usernames"]').forEach(i => i.remove());
        document.querySelectorAll('.user-checkbox:checked').forEach(cb => {
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = 'usernames';
            input.value = cb.value;
            bulkForm.appendChild(input);
        });
    }
});
