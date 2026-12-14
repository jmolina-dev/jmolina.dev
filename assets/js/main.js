// Portfolio Interactivity Script

document.addEventListener('DOMContentLoaded', () => {
    setupTheme();
    setupMobileMenu();
    setupTimelineScrollAnimation();
});

// Setup Dark/Light mode theme toggling
function setupTheme() {
    const themeToggleBtn = document.getElementById('theme-toggle');
    if (!themeToggleBtn) return;

    themeToggleBtn.addEventListener('click', () => {
        if (document.documentElement.classList.contains('dark')) {
            document.documentElement.classList.remove('dark');
            localStorage.setItem('theme', 'light');
        } else {
            document.documentElement.classList.add('dark');
            localStorage.setItem('theme', 'dark');
        }
    });
}

// Mobile Menu toggling logic
function setupMobileMenu() {
    const burgerBtn = document.getElementById('menu-burger');
    const closeBtn = document.getElementById('menu-close');
    const mobileMenu = document.getElementById('mobile-menu');
    if (!burgerBtn || !closeBtn || !mobileMenu) return;
    const mobileMenuLinks = mobileMenu.querySelectorAll('a');

    const openMenu = () => {
        mobileMenu.classList.remove('pointer-events-none', 'opacity-0');
        mobileMenu.classList.add('opacity-100');
    };

    const closeMenu = () => {
        mobileMenu.classList.add('pointer-events-none', 'opacity-0');
        mobileMenu.classList.remove('opacity-100');
    };

    burgerBtn.addEventListener('click', openMenu);
    closeBtn.addEventListener('click', closeMenu);
    mobileMenuLinks.forEach(link => link.addEventListener('click', closeMenu));
    mobileMenu.addEventListener('click', (event) => {
        if (event.target === mobileMenu) closeMenu();
    });
    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && mobileMenu.classList.contains('opacity-100')) {
            closeMenu();
        }
    });
}

// Fade in timeline cards when scrolling into viewport
function setupTimelineScrollAnimation() {
    const cards = document.querySelectorAll('.timeline-card');
    if (!cards.length) return;

    const observerOptions = {
        root: null,
        threshold: 0.15,
        rootMargin: '0px 0px -50px 0px'
    };

    const observer = new IntersectionObserver((entries, obs) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                entry.target.classList.remove('opacity-0', 'translate-y-8');
                entry.target.classList.add('opacity-100', 'translate-y-0');
                obs.unobserve(entry.target);
            }
        });
    }, observerOptions);

    cards.forEach(card => {
        card.classList.add('opacity-0', 'translate-y-8', 'transition-all', 'duration-500', 'ease-out');
        observer.observe(card);
    });
}

// Copy code block text to clipboard
function copyToClipboard(button) {
    const container = button.closest('.code-block');
    if (!container) return;
    const codeElement = container.querySelector('code');
    if (!codeElement) return;
    const text = codeElement.textContent;
    navigator.clipboard.writeText(text).then(() => {
        const label = button.querySelector('.copy-label');
        const copyIcon = button.querySelector('.icon-copy');
        const doneIcon = button.querySelector('.icon-done');
        if (label) label.textContent = 'Copiado';
        if (copyIcon) copyIcon.classList.add('hidden');
        if (doneIcon) doneIcon.classList.remove('hidden');
        button.classList.add('bg-teal-600', 'text-white');
        setTimeout(() => {
            if (label) label.textContent = 'Copiar';
            if (copyIcon) copyIcon.classList.remove('hidden');
            if (doneIcon) doneIcon.classList.add('hidden');
            button.classList.remove('bg-teal-600', 'text-white');
        }, 2000);
    });
}
