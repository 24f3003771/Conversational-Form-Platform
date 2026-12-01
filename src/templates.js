// Starter templates. They double as examples the AI can copy from.
export const TEMPLATES = {
  job_application: {
    name: 'Job application',
    schema: {
      title: 'Job Application',
      description: 'Apply for an open role.',
      fields: [
        { id: 'full_name', type: 'short_text', label: 'Full name', required: true },
        { id: 'email', type: 'email', label: 'Email', required: true },
        { id: 'phone', type: 'phone', label: 'Phone' },
        { id: 'experience', type: 'number', label: 'Years of experience', min: 0, max: 50 },
        { id: 'linkedin', type: 'short_text', label: 'LinkedIn profile URL', placeholder: 'https://linkedin.com/in/…' },
        { id: 'resume', type: 'file', label: 'Resume', accept: ['pdf', 'docx'], max_mb: 10, required: true },
        { id: 'why', type: 'long_text', label: 'Why do you want this role?', max: 2000 },
      ],
      settings: { confirmation_message: 'Thanks for applying! We will be in touch.' },
    },
  },
  customer_feedback: {
    name: 'Customer feedback / NPS',
    schema: {
      title: 'Customer Feedback',
      fields: [
        { id: 'nps', type: 'rating', label: 'How likely are you to recommend us to a friend?', max: 10, required: true },
        { id: 'liked', type: 'long_text', label: 'What did you like most?' },
        { id: 'improve', type: 'long_text', label: 'What should we improve?' },
        { id: 'email', type: 'email', label: 'Email (optional, if we may follow up)' },
      ],
      settings: { confirmation_message: 'Thank you for your feedback!' },
    },
  },
  event_rsvp: {
    name: 'Event registration / RSVP',
    schema: {
      title: 'Event RSVP',
      fields: [
        { id: 'name', type: 'short_text', label: 'Name', required: true },
        { id: 'email', type: 'email', label: 'Email', required: true },
        { id: 'attending', type: 'radio', label: 'Will you attend?', options: ['Yes', 'No', 'Maybe'], required: true },
        { id: 'guests', type: 'number', label: 'Number of guests', min: 0, max: 5 },
        { id: 'diet', type: 'checkbox', label: 'Dietary needs', options: ['Vegetarian', 'Vegan', 'Jain', 'Gluten-free'] },
      ],
      settings: { confirmation_message: 'See you there!' },
    },
  },
  internal_request: {
    name: 'Internal request (IT, leave, purchase)',
    schema: {
      title: 'Internal Request',
      fields: [
        { id: 'name', type: 'short_text', label: 'Your name', required: true },
        { id: 'email', type: 'email', label: 'Work email', required: true },
        { id: 'type', type: 'dropdown', label: 'Request type', options: ['IT support', 'Leave', 'Purchase', 'Other'], required: true },
        { id: 'details', type: 'long_text', label: 'Details', required: true },
        { id: 'needed_by', type: 'date', label: 'Needed by' },
      ],
    },
  },
  lead_capture: {
    name: 'Lead capture',
    schema: {
      title: 'Get in touch',
      fields: [
        { id: 'name', type: 'short_text', label: 'Name', required: true },
        { id: 'email', type: 'email', label: 'Email', required: true },
        { id: 'company', type: 'short_text', label: 'Company' },
        { id: 'interest', type: 'dropdown', label: 'I am interested in', options: ['Demo', 'Pricing', 'Partnership', 'Other'] },
        { id: 'consent', type: 'checkbox', label: 'I agree to be contacted about this enquiry', required: true },
      ],
    },
  },
};
