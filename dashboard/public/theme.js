// Before the first paint: the theme chosen in Settings, else the system's.
const theme = localStorage.getItem('theme');
if (theme) document.documentElement.dataset.theme = theme;
