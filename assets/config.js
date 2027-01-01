// Connect the site to Supabase so notes and alerts are shared by the whole team.
// Supabase dashboard → Project Settings → API (or "API Keys"):
//   supabaseUrl  = Project URL, e.g. "https://abcdxyz.supabase.co"
//   supabaseKey  = the *publishable* / "anon public" key (safe to put in a website)
// NEVER paste the secret / service_role key here: that one goes in GitHub secrets only.
//
// While these are blank, notes and alerts are saved only in your own browser.
window.TRACKER_CONFIG = {
  supabaseUrl: "https://kthcnbirwfekfbnoqahk.supabase.co",
  supabaseKey: "sb_publishable_B3CT13qhja3YEKA-r9FYPg_8Y5XXyLC",
};
